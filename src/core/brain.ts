/**
 * L2: the slow loop that reads the world through the tools, writes the soft layer, and commits its own
 * changes. Nothing here knows what a game is — it receives an adapter, a mind repository, and the
 * environment's own primitive manual, and composes one system prompt out of exactly those.
 *
 * The chat client is a plain OpenAI-compatible `/chat/completions` streaming call, so the engine is not
 * tied to a vendor. `fetchImpl` is injectable: the tests drive the whole loop offline with no network.
 */
import type { RawSnapshot } from "./adapter";
import { brainToolsFor, executeBrainTool, type BrainToolDeps, type BrainToolSpec } from "./brain-tools";

export type BrainFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface LlmConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  temperature?: number;
  maxTokens?: number;
  headers?: Record<string, string>;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  calls: number;
}

export interface FocusState {
  title: string;
  note: string;
  at: number;
}

export type BrainEvent =
  | { type: "content"; text: string }
  | { type: "tool"; name: string; ok: boolean }
  | { type: "usage"; usage: TokenUsage }
  /** One request's own tokens, for a 24 h ledger; `usage` stays the running total. */
  | { type: "usageDelta"; usage: { input: number; output: number; cacheRead: number; cacheWrite: number } }
  | { type: "focus"; focus: FocusState | null }
  | { type: "reply"; text: string; user?: string; question?: string }
  | { type: "error"; error: string };

export interface BrainOptions {
  llm: LlmConfig;
  /** The adapter's own primitive manual, verbatim. */
  manual: string;
  tools: BrainToolDeps;
  fetchImpl?: BrainFetch;
  onEvent?: (event: BrainEvent) => void;
  /** Soft context ceiling in estimated tokens; the oldest messages are folded into one line above it. */
  compactThresholdTokens?: number;
  /** How many of the newest messages survive a compaction untouched. */
  keepMessages?: number;
  maxToolRounds?: number;
  /**
   * Only a cross-generation review turn (or an offline test) writes modules synchronously. The foreground
   * L2 hands every code goal to the background engineer instead; a turn can override this flag.
   */
  allowDirectPropose?: boolean;
  clock?: () => number;
}

export interface BrainTurnInput {
  /** Why this turn started: a timer, a guard interruption, a human directive, a finished skill. */
  trigger: string;
  /** The current perception summary and vitals, as one block of text. */
  situation: string;
}

export interface BrainTurnResult {
  content: string;
  toolCalls: number;
  rounds: number;
  usage: TokenUsage;
  aborted: boolean;
}

export class BrainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrainError";
  }
}

const DEFAULT_COMPACT_TOKENS = 90000;
const DEFAULT_KEEP_MESSAGES = 10;
const DEFAULT_MAX_TOOL_ROUNDS = 4;

export const SET_FOCUS_TOOL: BrainToolSpec = {
  name: "set_focus",
  description:
    "Set the current multi-step macro objective shown to the audience (`title` = higher-level phase goal spanning multiple steps/areas, NOT the immediate micro-action; `note` = current concrete step or status), plus an optional reply to the latest viewer message.",
  parameters: {
    type: "object",
    properties: {
      title: {
        type: "string",
        description:
          "a phase-level macro goal spanning minutes or areas (do not overwrite it with single-room/single-action micro-steps; change only when the phase is reached or strategy shifts)",
      },
      note: { type: "string", description: "one short line for the immediate step right now, progress, or blocker" },
      danmaku_reply: {
        type: "object",
        description: "optional answer to the latest viewer danmaku, shown on the stream for a few seconds",
        properties: {
          user: { type: "string", description: "the viewer's nick, copied from the danmaku block" },
          question: { type: "string", description: "the viewer's line, shortened if needed" },
          reply: { type: "string", description: "one short answer in the audience's language, 60 characters at most" },
        },
        required: ["reply"],
      },
    },
    required: ["title"],
  },
};

/** The system prompt: the environment's primitive manual plus the soft-layer contract, and nothing else. */
export function buildSystemPrompt(manual: string): string {
  return [
    "你是 Myelin 的慢思考层：一个在实时世界里替自己写动作的智能体。你的每一步都发生在观众眼前。",
    "",
    "## 世界原语手册",
    "",
    manual.trim(),
    "",
    "## 软仓契约",
    "",
    "你所有的行为逻辑都住在一个 git 软仓里，你自己读它、改它；改完立刻生效，不需要重启。",
    "",
    "- `lib/*.js`：纯函数工具。按文件名顺序加载，任何模块里都能用 `lib` 对象调用它们的导出。",
    "- `perception/view.js`：`export function project(raw)`，把原始状态压成一帧 `{ summaryText, signals }`。",
    "  `summaryText` 是给人看的一句话；`signals` 是给反射和技能用的结构化数据。4Hz 调用，必须在 5ms 内返回。",
    "- `reflex/guard.js`、`reflex/tactics.js`、`reflex/motion.js`、`reflex/idle.js`：",
    "  `export function step(view, raw, mem)`，返回 `{ interrupt, reason, action }`。",
    "  guard 返回 `interrupt: true` 时会立刻打断正在跑的协程，并按它的 `action` 执行。",
    "  求值顺序是 guard → tactics → motion → idle，第一个给出 action 的槽位胜出。",
    "- `skills/*.js`：参数化协程技能。`export const SKILL_META = { name, description, params }` 声明参数；",
    "  `export function* run(params, ctx)` 里用 `yield ctx.call(名字, 参数)` 调原子操作，",
    "  `yield ctx.emit(一句话, 种类)` 给观众打一行浮字（种类可用 act / gain / warn），`return ctx.done(总结)` 结束。",
    "  每次 yield 之间安全护栏都会检查一次，所以技能不需要自己处理打断。",
    "- 没有行数或字节上限：模块该多大就多大；公共逻辑放进 `lib/`，不要在几个文件里复制。",
    "  沙盒会拒绝 require / import / process / eval / Function / Date / Promise / async / 死循环；5ms 是硬预算。",
    "",
    "## 工具怎么用",
    "",
    "- **分工先说清**：急事直接用 `call_syscall` 做完；写新技能、改 perception/reflex、修视图这类代码活，",
    "  一律用 `spawn_mind_task` 派给后台工程师，它瞬间返回，你同一回合继续用 `run_skill` 或 `call_syscall` 让角色动起来，",
    "  别站在原地看别人写代码。",
    "- 摘要永远可能漏东西。要做单次轻查，用 `inspect_raw` 按路径下钻（例如 `state.injuries`、`inventory.items[0..5]`），",
    "  它读的是没有裁剪过的原始状态，数组可以写区间；查一眼就去做决定，不要连着查十次。",
    "- `spawn_mind_task` 的参数：`goal`（一段话说清要改什么、要达到什么效果）、`files`（可选，相关模块路径）、",
    "  `note`（可选，补充线索）。后台工程师手上有 `inspect_raw`、`read_mind`、`propose_module`、`revert_module`；",
    "  它通过门禁的提交会照常出现在直播画面上，结束时会自动来叫你。",
    "- `mind_task_status` 看后台队列：谁在跑、谁在等、最近的结果。",
    "- `revert_module` 回滚一个文件，只动那一个文件。",
    "- 想立刻做一个动作，用 `call_syscall`；持续移动/战斗类原语会立刻返回 `started`，角色边走边受 4Hz 护栏保护，",
    "  走完或被打断会叫你。想把一串动作交给协程慢慢跑，用 `run_skill`；新建的协程技能提交后立刻可以运行。",
    "- 用 `set_focus` 维护阶段性宏观主线：`title` 写跨区域或跨多步的阶段目标（不要写成眼前这一步的小动作，达成或转向再换），`note` 才写眼下正在做的具体这一步；",
    "  `danmaku_reply` 用来回最近一条弹幕（`user` / `question` 从弹幕块里抄，`reply` 一句话，60 字以内）。",
    "",
    "## 写提交信息",
    "",
    "`commit_message` 是给直播间观众看的一句大白话中文：这次改了什么、为什么。",
    "不要出现哈希、文件名、目录名、路径或任何内部术语。观众只看得懂「它又学会了一件什么事」。",
    "",
    "一次回合里可以连续调用多个工具：每次调用后你会拿到结果，再决定下一步。手上的事做完了就给一句话收尾。",
  ].join("\n");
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

export interface ParsedUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Normalize one provider usage block into disjoint buckets (`input` = uncached input, `cacheRead` = cached input).
 * OpenAI/DeepSeek `prompt_tokens` includes cached tokens; Anthropic `input_tokens` already excludes them.
 */
export function parseUsageDelta(raw: Record<string, unknown> | null): ParsedUsage | null {
  if (raw === null) return null;
  const details = asRecord(raw.prompt_tokens_details) ?? {};
  const output = Math.max(0, numberAt(raw, "completion_tokens", "output_tokens"));
  const cacheRead = Math.max(
    0,
    numberAt(details, "cached_tokens") || numberAt(raw, "cache_read_input_tokens", "prompt_cache_hit_tokens"),
  );
  const cacheWrite = Math.max(0, numberAt(raw, "cache_creation_input_tokens"));

  let input: number;
  if (typeof raw.prompt_tokens === "number" && Number.isFinite(raw.prompt_tokens)) {
    const promptTotal = Math.max(0, raw.prompt_tokens);
    const explicitMiss = raw.prompt_cache_miss_tokens;
    input =
      typeof explicitMiss === "number" && Number.isFinite(explicitMiss) && explicitMiss >= 0 && explicitMiss <= promptTotal
        ? explicitMiss
        : Math.max(0, promptTotal - cacheRead);
  } else {
    input = Math.max(0, numberAt(raw, "input_tokens"));
  }

  if (input + output + cacheRead + cacheWrite <= 0) return null;
  return { input, output, cacheRead, cacheWrite };
}

function emptyUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 };
}

interface StreamChunk {
  choices?: Array<{
    delta?: { content?: string; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> };
    finish_reason?: string | null;
  }>;
  usage?: Record<string, unknown> | null;
}

export interface StreamResult {
  content: string;
  toolCalls: ToolCall[];
}

export class Brain {
  private readonly options: BrainOptions;
  private readonly fetchImpl: BrainFetch;
  private readonly clock: () => number;
  private readonly maxToolRounds: number;
  private readonly compactThreshold: number;
  private readonly keepMessages: number;
  private readonly listeners = new Set<(event: BrainEvent) => void>();
  private readonly history: ChatMessage[];
  private usage: TokenUsage = emptyUsage();
  private currentFocus: FocusState | null = null;
  private pendingQuestion = "";

  constructor(options: BrainOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.clock = options.clock ?? (() => Date.now());
    this.maxToolRounds = options.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
    this.compactThreshold = options.compactThresholdTokens ?? DEFAULT_COMPACT_TOKENS;
    this.keepMessages = Math.max(2, options.keepMessages ?? DEFAULT_KEEP_MESSAGES);
    this.history = [{ role: "system", content: buildSystemPrompt(options.manual) }];
  }

  get messages(): readonly ChatMessage[] {
    return this.history;
  }

  get tokens(): TokenUsage {
    return { ...this.usage };
  }

  get focus(): FocusState | null {
    return this.currentFocus;
  }

  subscribe(listener: (event: BrainEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** One L2 turn: send the situation, run every tool the model asks for, stop when it writes prose. */
  async runOnce(
    input: BrainTurnInput,
    signal?: AbortSignal,
    overrides: { allowDirectPropose?: boolean } = {},
  ): Promise<BrainTurnResult> {
    const turnSignal = signal ?? new AbortController().signal;
    const allowDirectPropose = overrides.allowDirectPropose ?? this.options.allowDirectPropose ?? false;
    this.history.push({ role: "user", content: `${input.trigger}\n\n[现场] ${input.situation}`.trim() });

    let rounds = 0;
    let toolCalls = 0;
    let content = "";

    for (;;) {
      if (turnSignal.aborted) return { content, toolCalls, rounds, usage: this.tokens, aborted: true };
      this.compactIfNeeded();

      const streamed = await this.chat(turnSignal, allowDirectPropose);
      const assistant: ChatMessage = { role: "assistant", content: streamed.content.length > 0 ? streamed.content : null };
      if (streamed.toolCalls.length > 0) assistant.tool_calls = streamed.toolCalls;
      this.history.push(assistant);

      if (streamed.content.trim().length > 0) {
        content = streamed.content.trim();
        this.emit({ type: "content", text: content });
      }

      if (streamed.toolCalls.length === 0) {
        return { content, toolCalls, rounds, usage: this.tokens, aborted: false };
      }

      toolCalls += streamed.toolCalls.length;
      for (const call of streamed.toolCalls) {
        if (turnSignal.aborted) return { content, toolCalls, rounds, usage: this.tokens, aborted: true };
        await this.runTool(call, turnSignal, allowDirectPropose);
      }

      rounds += 1;
      if (rounds >= this.maxToolRounds) {
        this.history.push({
          role: "user",
          content: `[系统] 这一回合已经连续调用了 ${rounds} 轮工具，先停下来，用一句话说清现在的状态。`,
        });
        return { content, toolCalls, rounds, usage: this.tokens, aborted: false };
      }
    }
  }

  /** A new generation starts with an empty head: the system prompt and the focus survive, nothing else. */
  resetHistory(): void {
    const system = this.history[0];
    if (system === undefined) return;
    this.history.length = 0;
    this.history.push(system);
  }

  /** A human (or the HUD) said something: it becomes the next turn's trigger and the danmaku question. */
  async directive(text: string, situation: string, signal?: AbortSignal): Promise<BrainTurnResult> {
    this.pendingQuestion = text.trim();
    return this.runOnce({ trigger: `观众发来一条指令：${text.trim()}`, situation }, signal);
  }

  private toolSpecs(allowDirectPropose: boolean): BrainToolSpec[] {
    return [...brainToolsFor(allowDirectPropose), SET_FOCUS_TOOL];
  }

  private async runTool(call: ToolCall, signal: AbortSignal, allowDirectPropose: boolean): Promise<void> {
    let args: Record<string, unknown> = {};
    if (call.function.arguments.trim().length > 0) {
      try {
        const parsed: unknown = JSON.parse(call.function.arguments);
        const record = asRecord(parsed);
        if (record === null) throw new BrainError("tool arguments must be a JSON object");
        args = record;
      } catch (error) {
        this.history.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify({ ok: false, error: `tool arguments were not valid JSON: ${describe(error)}` }),
        });
        this.emit({ type: "tool", name: call.function.name, ok: false });
        return;
      }
    }

    let result: unknown;
    if (call.function.name === "set_focus") {
      result = this.applyFocus(args);
    } else {
      result = await executeBrainTool(call.function.name, args, { ...this.options.tools, signal, allowDirectPropose });
    }
    const ok = asRecord(result)?.ok !== false;
    this.emit({ type: "tool", name: call.function.name, ok });
    this.history.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
  }

  private applyFocus(args: Record<string, unknown>): Record<string, unknown> {
    const title = typeof args.title === "string" ? args.title.trim() : "";
    if (title.length === 0) return { ok: false, error: "set_focus needs a non-empty title" };
    const focus: FocusState = {
      title,
      note: typeof args.note === "string" ? args.note.trim() : "",
      at: this.clock(),
    };
    this.currentFocus = focus;
    this.emit({ type: "focus", focus });
    const reply = asRecord(args.danmaku_reply) ?? (typeof args.reply === "string" ? { reply: args.reply } : null);
    if (reply !== null) {
      const text = typeof reply.reply === "string" ? reply.reply.trim() : "";
      if (text.length > 0) {
        this.pendingQuestion = "";
        this.emit({
          type: "reply",
          text,
          user: typeof reply.user === "string" ? reply.user.trim() : undefined,
          question: typeof reply.question === "string" ? reply.question.trim() : undefined,
        });
      }
    }
    return { ok: true, focus };
  }

  /** The latest viewer question, consumed once by the runtime that turns it into a danmaku card. */
  takeQuestion(): string {
    const question = this.pendingQuestion;
    this.pendingQuestion = "";
    return question;
  }

  private async chat(signal: AbortSignal, allowDirectPropose: boolean): Promise<StreamResult> {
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
      messages: this.history,
      tools: this.toolSpecs(allowDirectPropose).map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      })),
      tool_choice: "auto",
      stream: true,
      stream_options: { include_usage: true },
    };
    if (config.temperature !== undefined) body.temperature = config.temperature;
    if (config.maxTokens !== undefined) body.max_tokens = config.maxTokens;

    let response: Response;
    try {
      response = await this.fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal });
    } catch (error) {
      throw new BrainError(`the model endpoint could not be reached: ${describe(error)}`);
    }
    this.usage.calls += 1;
    if (!response.ok) {
      const detail = await safeText(response);
      throw new BrainError(`the model answered HTTP ${response.status}: ${detail.slice(0, 300)}`);
    }
    const streamed = await readCompletion(
      response,
      (delta) => this.emit({ type: "content", text: delta }),
      (usage) => this.accountUsage(usage),
    );
    this.emit({ type: "usage", usage: this.tokens });
    return { content: streamed.content, toolCalls: streamed.toolCalls };
  }

  private accountUsage(raw: Record<string, unknown> | null): void {
    const delta = parseUsageDelta(raw);
    if (delta === null) return;
    this.usage.input += delta.input;
    this.usage.output += delta.output;
    this.usage.cacheRead += delta.cacheRead;
    this.usage.cacheWrite += delta.cacheWrite;
    this.emit({ type: "usageDelta", usage: delta });
  }

  /** Fold everything older than the newest `keepMessages` into one summary line. Synchronous and lossless enough. */
  compactIfNeeded(): void {
    if (estimateTokens(this.history) <= this.compactThreshold) return;
    if (this.history.length <= this.keepMessages + 1) return;
    const system = this.history[0];
    if (system === undefined) return;
    const rest = this.history.slice(1);
    const cut = rest.length - this.keepMessages;
    const older = rest.slice(0, cut);
    const kept = rest.slice(cut);
    const lines: string[] = ["[更早的对话已压缩，只保留要点]"];
    for (const message of older) {
      const line = summarize(message);
      if (line.length > 0) lines.push(`- ${line}`);
    }
    this.history.length = 0;
    this.history.push(system, { role: "user", content: lines.join("\n") }, ...kept);
  }

  private emit(event: BrainEvent): void {
    this.options.onEvent?.(event);
    for (const listener of this.listeners) listener(event);
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    return describe(error);
  }
}

function summarize(message: ChatMessage): string {
  const content = typeof message.content === "string" ? message.content.replace(/\s+/g, " ").trim() : "";
  if (message.role === "tool") {
    const trimmed = content.length > 90 ? `${content.slice(0, 89)}…` : content;
    return `工具结果 ${trimmed}`;
  }
  const names = (message.tool_calls ?? []).map((call) => call.function.name).join("、");
  if (names.length > 0) return `${content}（调用了 ${names}）`.trim();
  const trimmed = content.length > 120 ? `${content.slice(0, 119)}…` : content;
  return trimmed;
}

/** Rough token estimate: CJK is about one token per character, Latin about one per four. */
export function estimateTokens(messages: readonly ChatMessage[]): number {
  let total = 0;
  for (const message of messages) {
    const text = message.content ?? "";
    const cjk = (text.match(/[\u3400-\u9fff]/g) ?? []).length;
    total += cjk + Math.ceil((text.length - cjk) / 4);
    for (const call of message.tool_calls ?? []) total += Math.ceil(call.function.arguments.length / 4);
  }
  return total;
}

function readUsageFrom(chunk: StreamChunk): Record<string, unknown> | null {
  return asRecord(chunk.usage);
}

export async function readCompletion(
  response: Response,
  onDelta: (text: string) => void,
  onUsage: (usage: Record<string, unknown>) => void,
): Promise<StreamResult> {
  let content = "";
  const calls = new Map<number, ToolCall>();
  const append = (chunk: StreamChunk): void => {
    const usage = readUsageFrom(chunk);
    if (usage !== null) onUsage(usage);
    const choice = chunk.choices?.[0];
    const delta = choice?.delta;
    if (delta !== undefined) {
      if (typeof delta.content === "string" && delta.content.length > 0) {
        content += delta.content;
        onDelta(delta.content);
      }
      for (const piece of delta.tool_calls ?? []) {
        const index = typeof piece.index === "number" ? piece.index : 0;
        const existing = calls.get(index) ?? { id: "", type: "function", function: { name: "", arguments: "" } };
        if (typeof piece.id === "string" && piece.id.length > 0) existing.id = piece.id;
        if (typeof piece.function?.name === "string" && piece.function.name.length > 0) existing.function.name += piece.function.name;
        if (typeof piece.function?.arguments === "string") existing.function.arguments += piece.function.arguments;
        calls.set(index, existing);
      }
    }
  };

  const contentType = response.headers.get("content-type") ?? "";
  if (response.body === null || contentType.includes("application/json")) {
    const payload = asRecord(JSON.parse(await response.text()));
    if (payload !== null) {
      const choice = Array.isArray(payload.choices) ? asRecord(payload.choices[0]) : null;
      const message = choice === null ? null : asRecord(choice.message);
      if (message !== null) {
        if (typeof message.content === "string") content = message.content;
        for (const [index, rawCall] of (Array.isArray(message.tool_calls) ? message.tool_calls : []).entries()) {
          const record = asRecord(rawCall);
          const fn = record === null ? null : asRecord(record.function);
          if (record === null || fn === null) continue;
          calls.set(index, {
            id: typeof record.id === "string" ? record.id : `call_${index}`,
            type: "function",
            function: {
              name: typeof fn.name === "string" ? fn.name : "",
              arguments: typeof fn.arguments === "string" ? fn.arguments : "",
            },
          });
        }
      }
    }
    const body = asRecord(payload === null ? null : payload.usage);
    if (body !== null) onUsage(body);
    return { content, toolCalls: sortCalls(calls) };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let streamEnded = false;
  try {
    while (!streamEnded) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line.startsWith("data:")) continue;
        const payload = line.slice("data:".length).trim();
        if (payload === "[DONE]") {
          streamEnded = true;
          break;
        }
        if (payload.length === 0) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(payload);
        } catch (error) {
          continue;
        }
        const chunk = asRecord(parsed);
        if (chunk === null) continue;
        append(chunk as StreamChunk);
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch (error) {
      // the stream is already closed; nothing to do
    }
  }
  return { content, toolCalls: sortCalls(calls) };
}

function sortCalls(calls: Map<number, ToolCall>): ToolCall[] {
  return [...calls.entries()].sort((left, right) => left[0] - right[0]).map((entry) => entry[1]);
}
