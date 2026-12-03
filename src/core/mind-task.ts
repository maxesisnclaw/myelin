/**
 * The background engineer. L2 must never stand still while code is written: it hands one goal to a
 * `MindTaskRunner`, gets an id back in the same millisecond, and keeps driving the body. The runner
 * owns a single-flight queue (one task at a time, at most three waiting), a clean small session per
 * task, and a tool surface that can only touch the mind repository — never the body.
 *
 * The model loop is pi-agent-core's `Agent` over a pi-ai stream function; one task is one short
 * transcript of its own, and a flaky endpoint is retried with backoff before the task is given up.
 */
import { Agent, type AgentEvent, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { contentText } from "@earendil-works/pi-ai";
import type { RawSnapshot } from "./adapter";
import {
  buildModel,
  createOpenAIStreamFn,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  type BrainFetch,
  type LlmConfig,
  type ParsedUsage,
} from "./pi-runtime";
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

const MIND_TASK_TOOL_NAMES = new Set(MIND_TASK_TOOLS.map((tool) => tool.name));

/** The one thing the engineer is told when it reaches for a tool it does not have. */
export function noBodyRefusal(name: string): string {
  return `后台工程师没有 ${name} 这个工具：只有 inspect_raw / read_mind / propose_module / revert_module / delete_module，身体由前台驾驶。`;
}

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
  /** A ready-made pi-ai stream function, for tests; production builds one over `fetchImpl`. */
  streamFn?: StreamFn;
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
  /** The model's real window (default 1_000_000) and native output ceiling (default 384_000). */
  contextWindow?: number;
  maxOutputTokens?: number;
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

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`tool argument "${key}" must be a non-empty string`);
  }
  return value;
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
    "  反射只做轻量瞬时安全兜底（保持简短清晰），不要把复杂路线或大段经验注释塞进反射里跟前台抢方向盘。",
    "- `skills/*.js`：参数化协程技能。`export const SKILL_META = { name, description, params }` 声明参数；",
    "  `export function* run(params, ctx)` 里用 `yield ctx.call(名字, 参数)` 调原子操作，",
    "  `yield ctx.emit(一句话, 种类)` 给观众打一行浮字（act / gain / warn），`return ctx.done(总结)` 结束。",
    "  每次 yield 之间安全护栏都会检查一次，技能不需要自己处理打断。",
    "- `knowledge/*.md`：跨世代攻略与实测心得（纯 Markdown，不进 JS 沙盒）。可用 `propose_module` / `delete_module` 读写或清理，跨世代经验放这里而不要堆在代码注释里。",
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
  private readonly streamFn: StreamFn;
  private readonly model: ReturnType<typeof buildModel>;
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
    this.maxRounds = options.maxRounds ?? MIND_TASK_MAX_ROUNDS;
    this.maxQueued = options.maxQueued ?? MIND_TASK_MAX_QUEUED;
    this.model = buildModel(options.llm, {
      contextWindow: options.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      maxOutputTokens: options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    });
    this.streamFn =
      options.streamFn ??
      createOpenAIStreamFn({
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
        ...(options.llm.apiKey === undefined ? {} : { apiKey: options.llm.apiKey }),
        ...(options.llm.headers === undefined ? {} : { headers: options.llm.headers }),
        ...(options.llm.temperature === undefined ? {} : { temperature: options.llm.temperature }),
        maxOutputTokens: options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
        maxRetries: Math.max(0, options.maxRequestRetries ?? 3),
        retryBaseMs: Math.max(0, options.retryBaseMs ?? 1500),
        onUsage: (delta) => this.accountUsage(delta),
      });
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
    } catch {
      return "";
    }
  }

  /** One task, one clean transcript: the manual, the goal, then whatever the engineer asks for. */
  private createAgent(task: RunningTask): Agent {
    let agent: Agent;
    let closingSent = false;
    const tools = MIND_TASK_TOOLS.map((spec) => this.agentTool(spec, task));
    agent = new Agent({
      initialState: {
        model: this.model,
        thinkingLevel: "off",
        systemPrompt: buildMindTaskPrompt(this.options.manual),
        tools,
      },
      streamFn: this.streamFn,
      toolExecution: "sequential",
      finishTurn: (turn) => {
        if (turn.toolResults.length > 0) task.rounds += 1;
        if (task.rounds >= this.maxRounds && !closingSent) {
          closingSent = true;
          agent.steer({
            role: "user",
            content: `[系统] 这一趟已经用满 ${this.maxRounds} 轮工具调用，先停下来，用一句话总结你改了什么、为什么。`,
            timestamp: Date.now(),
          });
          return { action: "continue" as const };
        }
        if (task.rounds >= this.maxRounds) return { action: "end" as const };
        return undefined;
      },
    });
    return agent;
  }

  private async run(task: RunningTask): Promise<void> {
    const agent = this.createAgent(task);
    let summary = "";
    let failure = "";
    const unsubscribe = agent.subscribe((event) => {
      this.normalizeBodyRefusal(event);
      if (event.type !== "message_end") return;
      const message = event.message;
      if (message.role !== "assistant") return;
      const text = contentText(message.content).trim();
      if (text.length > 0) summary = text;
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        failure = message.errorMessage ?? "the background model call failed";
      }
    });

    try {
      await agent.prompt(buildMindTaskTurn(task.request, this.situationText()));
      if (failure.length > 0) throw new Error(failure);
      this.finish(task, { status: "done", summary: summary === "" ? this.commitSummary(task) : summary });
    } catch (error) {
      this.finish(task, { status: "failed", summary, error: describe(error) });
    } finally {
      unsubscribe();
    }
  }

  /**
   * The engineer has no body. pi only knows the tools it was given, so a call to anything else comes back as
   * "tool not found"; replace that result, before the tool message is built, with the world's own refusal.
   */
  private normalizeBodyRefusal(event: AgentEvent): void {
    if (event.type !== "tool_execution_end") return;
    if (MIND_TASK_TOOL_NAMES.has(event.toolName)) return;
    const result = event.result as { content?: unknown } | null;
    if (result === null || typeof result !== "object") return;
    result.content = [{ type: "text", text: JSON.stringify({ ok: false, error: noBodyRefusal(event.toolName) }) }];
  }

  private agentTool(spec: MindTaskToolSpec, task: RunningTask): AgentTool {
    return {
      name: spec.name,
      label: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      execute: async (_id, params) => {
        const args = asRecord(params) ?? {};
        const result = this.runTool(spec.name, args, task);
        const ok = asRecord(result)?.ok !== false;
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) ?? "null" }],
          details: (result ?? null) as JsonValue,
          ...(ok ? {} : { isError: true }),
        };
      },
    };
  }

  private commitSummary(task: RunningTask): string {
    if (task.commits.length === 0) return "后台没有改动任何模块";
    const files = task.commits.map((commit) => commit.files.filter((file) => file !== "manifest.json").join("、")).join("；");
    return `后台提交了 ${files}`;
  }

  private runTool(name: string, args: Record<string, unknown>, task: RunningTask): unknown {
    try {
      switch (name) {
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
          return { ok: false, error: noBodyRefusal(name) };
      }
    } catch (error) {
      return { ok: false, error: describe(error) };
    }
  }

  private accountUsage(delta: ParsedUsage): void {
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
