/**
 * The background engineer. L2 must never stand still while code is written: it hands one goal to a
 * `MindTaskRunner`, gets an id back in the same millisecond, and keeps driving the body. The runner
 * owns a single-flight queue (one task at a time, at most three waiting), a clean small session per
 * task, and a tool surface that can only touch the mind repository — never the body.
 */
import type { RawSnapshot } from "./adapter";
import type { BrainFetch, ChatMessage, LlmConfig, StreamResult, ToolCall } from "./brain";
import { parseUsageDelta, readCompletion } from "./brain";
import type { MindRepo } from "./mind-repo";
import { inspectRaw } from "./inspect-raw";

export const MIND_TASK_MAX_ROUNDS = 10;
export const MIND_TASK_MAX_QUEUED = 3;

export interface MindTaskRequest {
  goal: string;
  files?: string[];
  note?: string;
}

export interface MindTaskCommit {
  sha: string;
  shortSha: string;
  message: string;
  files: string[];
  kind: "add" | "update" | "revert" | "delete";
}

export interface MindTaskResult {
  id: string;
  goal: string;
  status: "done" | "failed";
  commits: MindTaskCommit[];
  summary: string;
  error?: string;
}

export interface MindTaskActiveView {
  id: string;
  goal: string;
  status: "running";
  startedAt: number;
  rounds: number;
}

export interface MindTaskQueuedView {
  id: string;
  goal: string;
  queuedAt: number;
}

export interface MindTaskStatusView {
  active: MindTaskActiveView | null;
  queued: MindTaskQueuedView[];
  recent: MindTaskResult[];
}

export interface MindTaskSpawnResult {
  ok: true;
  id: string;
  status: "running" | "queued";
  queuedAhead?: number;
}

export interface MindTaskRefusal {
  ok: false;
  error: string;
}

export interface MindTaskToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** The engineer's whole world: look, read the mind, write a module, roll one back. No body, no skills. */
export const MIND_TASK_TOOLS: readonly MindTaskToolSpec[] = [
  {
    name: "inspect_raw",
    description: "Read the latest raw state by dot path with optional [index] or [from..to] segments.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "dot path; empty for top-level keys" } },
      required: ["path"],
    },
  },
  {
    name: "read_mind",
    description: "List the soft-layer modules, or read one of them in full.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "module path such as perception/view.js; omit to list" } },
    },
  },
  {
    name: "propose_module",
    description: "Write or replace one module under lib/, perception/, reflex/ or skills/. Gates, then a real commit and hot swap.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "module path, e.g. skills/drink_water.js" },
        code: { type: "string", description: "the full module source" },
        commit_message: { type: "string", description: "git commit subject, in the audience's plain language" },
        reason: { type: "string", description: "why this change exists, stored in the manifest" },
      },
      required: ["path", "code", "commit_message", "reason"],
    },
  },
  {
    name: "revert_module",
    description: "Roll one module back to its previous commit; no other slot or skill is touched.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "module path to roll back" },
        reason: { type: "string", description: "why the rollback is needed" },
      },
      required: ["path", "reason"],
    },
  },
  {
    name: "delete_module",
    description:
      "Retire an obsolete or redundant module under skills/ or lib/. Core perception/reflex slots cannot be deleted; sandbox load gate still runs.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "module path under skills/ or lib/, e.g. skills/old_walk.js" },
        commit_message: { type: "string", description: "git commit subject, in the audience's plain language" },
        reason: { type: "string", description: "why this module is retired" },
      },
      required: ["path", "commit_message", "reason"],
    },
  },
];

export interface MindTaskRunnerOptions {
  mind: MindRepo;
  llm: LlmConfig;
  /** The adapter's own primitive manual, verbatim: the engineer must speak the world's language. */
  manual: string;
  /** A compact view of the world as the foreground sees it right now. */
  situation?: () => string;
  /** The raw frame, used only when no `situation` was supplied. */
  latestRaw?: () => RawSnapshot | null;
  fetchImpl?: BrainFetch;
  onComplete?: (result: MindTaskResult) => void;
  /** One usage delta per model answer, for the 24 h ledger. */
  onUsage?: (usage: { input: number; output: number; cacheRead: number; cacheWrite: number }) => void;
  onEvent?: (event: { type: "spawned" | "started" | "finished"; task: MindTaskResult | MindTaskActiveView }) => void;
  clock?: () => number;
  maxRounds?: number;
  maxQueued?: number;
  /** Max retries for transient network / 5xx disconnects on a single model call (default 3). */
  maxRequestRetries?: number;
  /** Initial backoff delay in ms before the first retry (default 1500). */
  retryBaseMs?: number;
}

interface RunningTask {
  id: string;
  request: MindTaskRequest;
  status: "queued" | "running";
  queuedAt: number;
  startedAt: number;
  rounds: number;
  commits: MindTaskCommit[];
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function numberAt(source: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return 0;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`tool argument "${key}" must be a non-empty string`);
  }
  return value;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    return describe(error);
  }
}

/** The engineer's system prompt: the world's manual plus the soft-layer contract, and nothing else. */
export function buildMindTaskPrompt(manual: string): string {
  return [
    "你是 Myelin 的后台工程师：只在软仓里写代码的智能体。前台角色正在实时世界里行动，身体不归你。",
    "",
    "## 世界原语手册",
    "",
    manual.trim(),
    "",
    "## 软仓契约",
    "",
    "你所有的代码住在同一个 git 软仓里；改完立刻生效，不需要重启。",
    "",
    "- `lib/*.js`：纯函数工具。按文件名顺序加载，任何模块里都能用 `lib` 对象调用它们的导出。",
    "- `perception/view.js`：`export function project(raw)`，把原始状态压成一帧 `{ summaryText, signals }`。",
    "  `summaryText` 是给人看的一句话；`signals` 是给反射和技能用的结构化数据。4Hz 调用，必须在 5ms 内返回。",
    "- `reflex/guard.js`、`reflex/tactics.js`、`reflex/motion.js`、`reflex/idle.js`：",
    "  `export function step(view, raw, mem)`，返回 `{ interrupt, reason, action }`。",
    "  求值顺序是 guard → tactics → motion → idle，第一个给出 action 的槽位胜出。guard 的 interrupt 会立刻打断正在跑的动作。",
    "- `skills/*.js`：参数化协程技能。`export const SKILL_META = { name, description, params }` 声明参数；",
    "  `export function* run(params, ctx)` 里用 `yield ctx.call(名字, 参数)` 调原子操作，",
    "  `yield ctx.emit(一句话, 种类)` 给观众打一行浮字（act / gain / warn），`return ctx.done(总结)` 结束。",
    "  每次 yield 之间安全护栏都会检查一次，技能不需要自己处理打断。",
    "- 没有行数或字节上限：模块该多大就多大；公共逻辑放进 `lib/`，不要在几个文件里复制。",
    "  沙盒会拒绝 require / import / process / eval / Function / Date / Promise / async / 死循环；5ms 是硬预算。",
    "",
    "## 你的工具",
    "",
    "- `inspect_raw`：按路径读当前最新一份原始状态（数组可以写区间，例如 `inventory.items[0..5]`），确认字段真的叫什么。",
    "- `read_mind`：不传路径列出所有模块；传路径读那个模块的完整源码。",
    "- `propose_module`：写或替换一个模块，给出完整文件内容。它会跑静态门禁、全量加载冒烟和一次真实 git 提交；",
    "  成功立刻生效，失败会原样告诉你原因。一次只改一个文件。",
    "- `revert_module`：把一个模块回滚到上一版，只动那一个文件。",
    "- `delete_module`：退役不再需要、重复或已被合并的 `skills/*.js` 或无引用 `lib/*.js`（核心感知与反射不可删），同样过全量加载冒烟并真实提交，保持软仓精干。",
    "你没有 `call_syscall` / `run_skill`：身体由前台驾驶，你只写代码。",
    "",
    "## 怎么干",
    "",
    "- 先读清楚要改的模块现在的样子，再一次性给出完整的新文件；不要凭想象写字段名。",
    "- 结尾用一句话说清改了什么、为什么——这句话会回到前台。",
    "- `commit_message` 是给直播间观众看的一句大白话中文：这次改了什么、为什么。不要出现哈希、文件名、目录名、路径或内部术语。",
  ].join("\n");
}

/** The per-task user message: goal, the files it points at, the note, and one compact view of the world. */
export function buildMindTaskTurn(request: MindTaskRequest, snapshot: string): string {
  const files = request.files !== undefined && request.files.length > 0 ? request.files.join("、") : "（没指定，自己从软仓里找）";
  const lines = [`[后台任务] ${request.goal}`, `相关模块：${files}`];
  if (request.note !== undefined && request.note.trim() !== "") lines.push(`补充线索：${request.note.trim()}`);
  if (snapshot.trim() !== "") lines.push("", "当前现场快照：", snapshot.trim());
  return lines.join("\n");
}

export class MindTaskRunner {
  private readonly options: MindTaskRunnerOptions;
  private readonly clock: () => number;
  private readonly fetchImpl: BrainFetch;
  private readonly maxRounds: number;
  private readonly maxQueued: number;
  private readonly queue: RunningTask[] = [];
  private readonly recent: MindTaskResult[] = [];
  private readonly idleWaiters: Array<() => void> = [];
  private running: RunningTask | null = null;
  private seq = 0;

  constructor(options: MindTaskRunnerOptions) {
    this.options = options;
    this.clock = options.clock ?? (() => Date.now());
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.maxRounds = options.maxRounds ?? MIND_TASK_MAX_ROUNDS;
    this.maxQueued = options.maxQueued ?? MIND_TASK_MAX_QUEUED;
  }

  /** Hand one goal to the background. Returns at once: the caller keeps walking. */
  spawn(request: MindTaskRequest): MindTaskSpawnResult | MindTaskRefusal {
    const goal = typeof request.goal === "string" ? request.goal.trim() : "";
    if (goal === "") return { ok: false, error: "spawn_mind_task 需要一句非空的 goal：要改什么、要达到什么效果" };
    const files = Array.isArray(request.files) ? request.files.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "") : [];
    const note = typeof request.note === "string" ? request.note.trim() : "";
    if (this.queue.length >= this.maxQueued) {
      const running = this.running === null ? "0" : "1";
      return {
        ok: false,
        error: `后台编码任务已经排满：${running} 个在跑、${this.queue.length} 个在等（最多等 ${this.maxQueued} 个），这条先不接；等队列空一点再派。`,
      };
    }

    const task: RunningTask = {
      id: `mt-${(this.seq += 1)}-${this.clock()}`,
      request: { goal, files, note },
      status: "queued",
      queuedAt: this.clock(),
      startedAt: 0,
      rounds: 0,
      commits: [],
    };

    if (this.running === null) {
      this.start(task);
      return { ok: true, id: task.id, status: "running" };
    }
    this.queue.push(task);
    return { ok: true, id: task.id, status: "queued", queuedAhead: this.queue.length };
  }

  status(): MindTaskStatusView {
    const running = this.running;
    return {
      active:
        running === null
          ? null
          : { id: running.id, goal: running.request.goal, status: "running", startedAt: running.startedAt, rounds: running.rounds },
      queued: this.queue.map((task) => ({ id: task.id, goal: task.request.goal, queuedAt: task.queuedAt })),
      recent: [...this.recent],
    };
  }

  /** Resolves when nothing is running and nothing is waiting (tests, and a clean shutdown). */
  whenIdle(): Promise<void> {
    if (this.running === null && this.queue.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  private start(task: RunningTask): void {
    this.running = task;
    task.status = "running";
    task.startedAt = this.clock();
    this.options.onEvent?.({ type: "started", task: this.activeView(task) });
    void this.run(task)
      .catch((error: unknown) => {
        // run() already turns its own failures into a result; this is only a last-resort guard
        this.finish(task, { status: "failed", summary: "", error: describe(error) });
      });
  }

  private finish(task: RunningTask, outcome: { status: "done" | "failed"; summary: string; error?: string }): void {
    const result: MindTaskResult = {
      id: task.id,
      goal: task.request.goal,
      status: outcome.status,
      commits: [...task.commits],
      summary: outcome.summary,
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    };
    this.running = null;
    this.recent.unshift(result);
    if (this.recent.length > 10) this.recent.length = 10;
    this.options.onEvent?.({ type: "finished", task: result });
    try {
      this.options.onComplete?.(result);
    } finally {
      this.pump();
    }
  }

  private pump(): void {
    const next = this.queue.shift();
    if (next !== undefined) {
      this.start(next);
      return;
    }
    while (this.idleWaiters.length > 0) this.idleWaiters.shift()!();
  }

  private activeView(task: RunningTask): MindTaskActiveView {
    return { id: task.id, goal: task.request.goal, status: "running", startedAt: task.startedAt, rounds: task.rounds };
  }

  private situationText(): string {
    try {
      if (this.options.situation !== undefined) return this.options.situation();
      const snapshot = this.options.latestRaw?.() ?? null;
      if (snapshot === null) return "";
      return JSON.stringify(snapshot.data).slice(0, 4000);
    } catch (error) {
      return "";
    }
  }

  private async run(task: RunningTask): Promise<void> {
    const messages: ChatMessage[] = [
      { role: "system", content: buildMindTaskPrompt(this.options.manual) },
      { role: "user", content: buildMindTaskTurn(task.request, this.situationText()) },
    ];
    let summary = "";

    try {
      for (;;) {
        const streamed = await this.chat(messages);
        const assistant: ChatMessage = { role: "assistant", content: streamed.content.length > 0 ? streamed.content : null };
        if (streamed.toolCalls.length > 0) assistant.tool_calls = streamed.toolCalls;
        messages.push(assistant);
        if (streamed.content.trim().length > 0) summary = streamed.content.trim();
        if (streamed.toolCalls.length === 0) break;

        for (const call of streamed.toolCalls) {
          const result = this.runTool(call, task);
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
        }

        task.rounds += 1;
        if (task.rounds >= this.maxRounds) {
          messages.push({
            role: "user",
            content: `[系统] 这一趟已经用满 ${this.maxRounds} 轮工具调用，先停下来，用一句话总结你改了什么、为什么。`,
          });
          const closing = await this.chat(messages);
          if (closing.content.trim().length > 0) summary = closing.content.trim();
          break;
        }
      }
      this.finish(task, { status: "done", summary: summary === "" ? this.commitSummary(task) : summary });
    } catch (error) {
      this.finish(task, { status: "failed", summary, error: describe(error) });
    }
  }

  private commitSummary(task: RunningTask): string {
    if (task.commits.length === 0) return "后台没有改动任何模块";
    const files = task.commits.map((commit) => commit.files.filter((file) => file !== "manifest.json").join("、")).join("；");
    return `后台提交了 ${files}`;
  }

  private runTool(call: ToolCall, task: RunningTask): unknown {
    let args: Record<string, unknown> = {};
    if (call.function.arguments.trim().length > 0) {
      const parsed: unknown = JSON.parse(call.function.arguments);
      const record = asRecord(parsed);
      if (record === null) return { ok: false, error: "tool arguments must be a JSON object" };
      args = record;
    }

    try {
      switch (call.function.name) {
        case "inspect_raw": {
          const snapshot = this.options.latestRaw?.() ?? null;
          if (snapshot === null) return { ok: false, error: "no raw snapshot has been read yet" };
          return { ok: true, ...inspectRaw(snapshot.data, requireString(args, "path")) };
        }
        case "read_mind": {
          const path = args.path;
          if (path === undefined || path === "") return { ok: true, files: this.options.mind.listFiles() };
          return { ok: true, ...this.options.mind.inspectPath(requireString(args, "path")) };
        }
        case "propose_module": {
          const result = this.options.mind.proposeChange({
            path: requireString(args, "path"),
            code: requireString(args, "code"),
            message: requireString(args, "commit_message"),
            reason: requireString(args, "reason"),
          });
          task.commits.push({ sha: result.sha, shortSha: result.shortSha, message: result.message, files: [...result.files], kind: result.kind });
          return { ok: true, ...result };
        }
        case "revert_module": {
          const result = this.options.mind.revertFile(requireString(args, "path"), requireString(args, "reason"));
          task.commits.push({ sha: result.sha, shortSha: result.shortSha, message: result.message, files: [...result.files], kind: result.kind });
          return { ok: true, ...result };
        }
        case "delete_module": {
          const result = this.options.mind.deleteFile(
            requireString(args, "path"),
            requireString(args, "reason"),
            requireString(args, "commit_message"),
          );
          task.commits.push({ sha: result.sha, shortSha: result.shortSha, message: result.message, files: [...result.files], kind: result.kind });
          return { ok: true, ...result };
        }
        default:
          return {
            ok: false,
            error: `后台工程师没有 ${call.function.name} 这个工具：只有 inspect_raw / read_mind / propose_module / revert_module / delete_module，身体由前台驾驶。`,
          };
      }
    } catch (error) {
      return { ok: false, error: describe(error) };
    }
  }

  private async chat(messages: ChatMessage[]): Promise<StreamResult> {
    const config = this.options.llm;
    const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream",
      ...(config.headers ?? {}),
    };
    if (config.apiKey !== undefined && config.apiKey.length > 0) headers.authorization = `Bearer ${config.apiKey}`;

    const body: Record<string, unknown> = {
      model: config.model,
      messages,
      tools: MIND_TASK_TOOLS.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      })),
      tool_choice: "auto",
      stream: true,
      stream_options: { include_usage: true },
    };
    if (config.temperature !== undefined) body.temperature = config.temperature;
    if (config.maxTokens !== undefined) body.max_tokens = config.maxTokens;

    const maxRetries = Math.max(0, this.options.maxRequestRetries ?? 3);
    const retryBaseMs = Math.max(0, this.options.retryBaseMs ?? 1500);
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      let response: Response;
      try {
        response = await this.fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body) });
      } catch (error) {
        lastError = new Error(`后台任务的模型端点连不上：${describe(error)}`);
        if (attempt < maxRetries) {
          await sleepMs(retryBaseMs * 2 ** attempt);
          continue;
        }
        throw lastError;
      }

      if (!response.ok) {
        const detail = await safeText(response);
        const retryable = response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504;
        lastError = new Error(`后台任务的模型返回 HTTP ${response.status}: ${detail.slice(0, 300)}`);
        if (retryable && attempt < maxRetries) {
          await sleepMs(retryBaseMs * 2 ** attempt);
          continue;
        }
        throw lastError;
      }

      const usages: Array<Record<string, unknown>> = [];
      try {
        const result = await readCompletion(
          response,
          () => undefined,
          (usage) => usages.push(usage),
        );
        for (const usage of usages) this.accountUsage(usage);
        return result;
      } catch (error) {
        lastError = new Error(`后台任务的模型连接中途断开：${describe(error)}`);
        if (attempt < maxRetries) {
          await sleepMs(retryBaseMs * 2 ** attempt);
          continue;
        }
        throw lastError;
      }
    }
    throw lastError ?? new Error("后台任务的模型调用失败");
  }

  private accountUsage(raw: Record<string, unknown>): void {
    const delta = parseUsageDelta(raw);
    if (delta === null) return;
    this.options.onUsage?.(delta);
  }
}

/** One line for the foreground: what the background did, in the audience's words. */
export function describeMindTaskResult(result: MindTaskResult): string {
  if (result.status === "failed") {
    return `后台编码任务失败了：${result.error ?? result.summary ?? "原因不明"}。`;
  }
  const files = [...new Set(result.commits.flatMap((commit) => commit.files))].filter((file) => file !== "manifest.json");
  if (files.length === 0) return `后台编码任务已完成：${result.summary || "核对了一遍，没有需要改的。"}`;
  const allDeletes = result.commits.length > 0 && result.commits.every((commit) => commit.kind === "delete");
  const subject = allDeletes
    ? "退役了冗余模块"
    : files.some((file) => file.startsWith("skills/"))
      ? "提交了新技能"
      : "提交了改动";
  const detail = result.summary.trim() === "" ? "" : `（${result.summary.trim()}）`;
  return `后台编码任务已完成：${subject} ${files.join("、")}${detail}，现在可以直接 run_skill 或让角色继续。`;
}
