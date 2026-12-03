/**
 * Context-window handover: when the foreground is running out of window (or has become slow to first token),
 * a background pass rewrites this life's living note and the foreground switches to a fresh context at its next
 * idle turn boundary — without ever stopping the character to do it.
 *
 * Two gates open a handover:
 *   (a) `lastPromptTokens >= softContextRatio * contextWindow` AND at least three TTFT samples AND
 *       `rollingMedianTtftMs >= ttftThresholdMs`;
 *   (b) `lastPromptTokens >= hardContextRatio * contextWindow` regardless of TTFT, so the provider never
 *       answers 400 for an oversized request.
 *
 * One handover runs at a time, and a finished switch buys a few rounds of quiet (`cooldownRounds`) so a slow
 * prefix can not trigger it again immediately.
 *
 * The background pass freezes `(historySnapshot, snapshotLen, note, noteRevision)` before it starts. If the
 * foreground rewrote the living note while it was thinking, the draft is stale and is discarded instead of
 * silently overwriting the newer page. Otherwise the new context is: system prompt + the newest living note
 * as the first stable anchor + everything the foreground said and did while the pass ran. Old bulky
 * `inspect_raw` results are folded into a compact placeholder so the fresh window starts lean.
 */
import { Agent, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import type { LifeNotePort, LifeNoteState } from "./life-note";
import { estimateTokens, type ChatMessage, type LlmCallMetrics } from "./pi-runtime";

export interface ContextHandoverConfig {
  /** The model's real context window. */
  contextWindow: number;
  /** Fraction of the window where a handover becomes desirable (default 0.20). */
  softContextRatio?: number;
  /** Fraction of the window where a handover is forced, whatever the latency says (default 0.90). */
  hardContextRatio?: number;
  /** Rolling median TTFT that makes the soft gate count (default 6000 ms). */
  ttftThresholdMs?: number;
  /** How many recent TTFT samples the rolling median uses (default 5). */
  sampleSize?: number;
  /** Minimum samples before the TTFT side of the soft gate may fire (default 3). */
  minTtftSamples?: number;
  /** Quiet rounds a fresh context gets before another handover may start (default 3). */
  cooldownRounds?: number;
}

export const DEFAULT_SOFT_CONTEXT_RATIO = 0.2;
export const DEFAULT_HARD_CONTEXT_RATIO = 0.9;
export const DEFAULT_TTFT_THRESHOLD_MS = 6_000;
export const DEFAULT_TTFT_SAMPLES = 5;
export const DEFAULT_MIN_TTFT_SAMPLES = 3;
export const DEFAULT_COOLDOWN_ROUNDS = 3;

export interface ContextMetrics {
  lastPromptTokens: number;
  contextWindow: number;
  rollingMedianTtftMs: number | null;
  handoverCount: number;
  handoverInFlight: boolean;
}

export type HandoverReason = "hard-ceiling" | "soft-ttft";

export interface HandoverSample {
  promptTokens: number;
  ttftMs: number;
}

const median = (values: readonly number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? null;
  const left = sorted[middle - 1] ?? 0;
  const right = sorted[middle] ?? 0;
  return (left + right) / 2;
};

/** The gate itself: samples, thresholds, single flight and the post-switch quiet period. */
export class ContextHandoverTracker {
  private readonly config: ContextHandoverConfig;
  private readonly samples: HandoverSample[] = [];
  private rounds = 0;
  private cooldownUntilRound = 0;
  private handovers = 0;
  private flight = false;

  constructor(config: ContextHandoverConfig) {
    this.config = config;
  }

  get contextWindow(): number {
    return this.config.contextWindow;
  }

  get lastPromptTokens(): number {
    return this.samples.length === 0 ? 0 : this.samples[this.samples.length - 1]!.promptTokens;
  }

  get rollingMedianTtftMs(): number | null {
    return median(this.samples.map((sample) => sample.ttftMs));
  }

  get inFlight(): boolean {
    return this.flight;
  }

  /** One foreground call is over: its real prompt size and its real time to first chunk. */
  recordCall(sample: HandoverSample): void {
    const promptTokens = Math.max(0, Math.round(sample.promptTokens));
    const ttftMs = Math.max(0, Math.round(sample.ttftMs));
    this.samples.push({ promptTokens, ttftMs });
    const keep = Math.max(1, this.config.sampleSize ?? DEFAULT_TTFT_SAMPLES);
    while (this.samples.length > keep) this.samples.shift();
  }

  /** One foreground turn finished (the unit of the cooldown window). */
  noteRound(): void {
    this.rounds += 1;
  }

  /** Which gate is open right now, if any. */
  gate(): HandoverReason | null {
    if (this.flight) return null;
    if (this.rounds < this.cooldownUntilRound) return null;
    const last = this.lastPromptTokens;
    const hard = (this.config.hardContextRatio ?? DEFAULT_HARD_CONTEXT_RATIO) * this.config.contextWindow;
    if (last >= hard) return "hard-ceiling";
    const soft = (this.config.softContextRatio ?? DEFAULT_SOFT_CONTEXT_RATIO) * this.config.contextWindow;
    const minimum = this.config.minTtftSamples ?? DEFAULT_MIN_TTFT_SAMPLES;
    if (this.samples.length < minimum) return null;
    const rolling = this.rollingMedianTtftMs ?? 0;
    if (last >= soft && rolling >= (this.config.ttftThresholdMs ?? DEFAULT_TTFT_THRESHOLD_MS)) return "soft-ttft";
    return null;
  }

  shouldTrigger(): boolean {
    return this.gate() !== null;
  }

  /** Claim the single flight; false when another pass is already out or the quiet period is still on. */
  begin(): boolean {
    if (this.gate() === null) return false;
    this.flight = true;
    return true;
  }

  /** A finished switch: count it and give the new context its quiet rounds. */
  complete(): void {
    if (!this.flight) return;
    this.flight = false;
    this.handovers += 1;
    this.cooldownUntilRound = this.rounds + Math.max(0, this.config.cooldownRounds ?? DEFAULT_COOLDOWN_ROUNDS);
  }

  /** A pass that produced nothing: release the flight without counting a switch. */
  release(): void {
    this.flight = false;
  }

  metrics(): ContextMetrics {
    return {
      lastPromptTokens: this.lastPromptTokens,
      contextWindow: this.config.contextWindow,
      rollingMedianTtftMs: this.rollingMedianTtftMs,
      handoverCount: this.handovers,
      handoverInFlight: this.flight,
    };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// the background pass and the safe-point switch
// ---------------------------------------------------------------------------------------------------------------

export interface HandoverPlan {
  /** The complete new Markdown page the background pass wrote. */
  content: string;
  /** The frozen transcript length the draft was written against. */
  snapshotLen: number;
  /** The living note's revision when the draft started; a newer revision means the draft is stale. */
  snapshotNoteRevision: number;
  /** Which gate opened it. */
  reason: HandoverReason;
  at: number;
}

export type HandoverEvent =
  | { type: "started"; reason: HandoverReason; snapshotLen: number; noteRevision: number; lastPromptTokens: number; rollingMedianTtftMs: number | null }
  | { type: "ready"; noteChars: number; snapshotLen: number }
  | { type: "discarded"; reason: string; snapshotNoteRevision: number; noteRevision: number }
  | { type: "applied"; noteRevision: number; messages: number }
  | { type: "failed"; error: string };

export interface ContextHandoverOptions {
  contextWindow: number;
  lifeNote: LifeNotePort;
  model: Model<string>;
  streamFn: StreamFn;
  softContextRatio?: number;
  hardContextRatio?: number;
  ttftThresholdMs?: number;
  sampleSize?: number;
  minTtftSamples?: number;
  cooldownRounds?: number;
  /** Hard ceiling for the frozen transcript handed to the background pass, in characters. */
  maxTranscriptChars?: number;
  onEvent?: (event: HandoverEvent) => void;
  /** The background pass is measured like any other call, for the operator's log. */
  onLlmCall?: (metrics: LlmCallMetrics) => void;
  clock?: () => number;
}

export const HANDOVER_SYSTEM_PROMPT = [
  "你是 Myelin 的上下文整理器。前台角色正在实时世界里行动，身体不归你，你也不对观众说话。",
  "你的唯一任务：通读下面的对话与旧活笔记，写出新版完整 Markdown 活笔记。它会成为下一个上下文世代的第一段稳定锚点。",
  "",
  "写作要求：",
  "- 保留：长期大目标与其推进到什么程度、已知的坐标与地点、路线与通过条件、据点与安全屋、关键物资与位置、未完成的计划、失败过的做法与原因、当前风险。",
  "- 删掉：已经解决的临时麻烦、重复的信息、纯寒暄。旧笔记里过时的条目要改写或删除，不要层层堆叠。",
  "- 用 Markdown 组织（## 小节、- 列表、必要时用表格）；坐标、物品名、地名按原文照抄，不要估算或改写。",
  "- 整篇重写，不要只说「同上」「无变化」；也不要复制整段对话原文。",
  "- 篇幅控制在真正有用的范围内：宁可短而准，不要长而糊。",
  "",
  "写完后调用 submit_handover_note 提交全文，一次即可。",
].join("\n");

/** Render the frozen transcript as plain lines for the background pass. */
export function renderTranscript(messages: readonly ChatMessage[], maxChars: number): string {
  const lines: string[] = [];
  let budget = Math.max(1000, maxChars);
  const nameById = new Map<string, string>();
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) nameById.set(call.id, call.function.name);
  }
  for (const message of messages) {
    if (message.role === "system") continue;
    let label = message.role === "user" ? "前台" : message.role === "assistant" ? "你自己" : `工具 ${nameById.get(message.tool_call_id ?? "") ?? ""}`;
    let text = (message.content ?? "").replace(/\r/g, "").trim();
    if (message.role === "assistant" && (message.tool_calls ?? []).length > 0) {
      const names = (message.tool_calls ?? []).map((call) => call.function.name).join("、");
      text = `${text}${text.length > 0 ? "\n" : ""}（调用工具：${names}）`;
    }
    if (text.length === 0) continue;
    if (text.length > 2000) text = `${text.slice(0, 1990)}…（已截断）`;
    if (budget - text.length < 0) {
      lines.push(`（更早的内容已省略）`);
      break;
    }
    budget -= text.length;
    lines.push(`[${label}] ${text}`);
  }
  return lines.join("\n");
}

/** The body of a fresh context: drop system messages, keep the newest rounds when the increments are thin. */
export function tailRounds(messages: readonly ChatMessage[], rounds: number): ChatMessage[] {
  const withoutSystem = messages.filter((message) => message.role !== "system");
  const starts: number[] = [];
  for (const [index, message] of withoutSystem.entries()) {
    if (message.role === "user") starts.push(index);
  }
  if (starts.length === 0) return withoutSystem;
  const wanted = Math.max(1, rounds);
  const start = starts[Math.max(0, starts.length - wanted)] ?? 0;
  return withoutSystem.slice(start);
}

/**
 * Fold bulky `inspect_raw` results older than the newest `keepRounds` turns into a compact placeholder. Recent
 * results stay verbatim: they are the ones the next decision is actually based on.
 */
export function stripStaleInspectRaw(messages: readonly ChatMessage[], keepRounds = 2, maxChars = 400): ChatMessage[] {
  const nameById = new Map<string, string>();
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) nameById.set(call.id, call.function.name);
  }
  const starts: number[] = [];
  for (const [index, message] of messages.entries()) {
    if (message.role === "user") starts.push(index);
  }
  const boundary = starts.length > keepRounds ? (starts[starts.length - keepRounds] ?? 0) : 0;
  return messages.map((message, index) => {
    if (index >= boundary) return message;
    if (message.role !== "tool") return message;
    if (nameById.get(message.tool_call_id ?? "") !== "inspect_raw") return message;
    const content = message.content ?? "";
    if (content.length <= maxChars) return message;
    return {
      ...message,
      content: JSON.stringify({
        ok: true,
        stripped: "更早的 inspect_raw 结果已在下一次上下文换代时剥离，只保留占位；需要时重新查这条路径。",
        chars: content.length,
      }),
    };
  });
}

export interface AppliedHandover {
  discarded: boolean;
  note: LifeNoteState;
  /** The new context body, without its system prompt. Empty when the draft was discarded. */
  body: ChatMessage[];
  plan: HandoverPlan;
}

export class ContextHandoverRunner {
  private readonly options: ContextHandoverOptions;
  private readonly tracker: ContextHandoverTracker;
  private readonly clock: () => number;
  private pending: HandoverPlan | null = null;
  private work: Promise<void> | null = null;

  constructor(options: ContextHandoverOptions) {
    this.options = options;
    this.clock = options.clock ?? (() => Date.now());
    this.tracker = new ContextHandoverTracker({
      contextWindow: options.contextWindow,
      ...(options.softContextRatio === undefined ? {} : { softContextRatio: options.softContextRatio }),
      ...(options.hardContextRatio === undefined ? {} : { hardContextRatio: options.hardContextRatio }),
      ...(options.ttftThresholdMs === undefined ? {} : { ttftThresholdMs: options.ttftThresholdMs }),
      ...(options.sampleSize === undefined ? {} : { sampleSize: options.sampleSize }),
      ...(options.minTtftSamples === undefined ? {} : { minTtftSamples: options.minTtftSamples }),
      ...(options.cooldownRounds === undefined ? {} : { cooldownRounds: options.cooldownRounds }),
    });
  }

  metrics(): ContextMetrics {
    return this.tracker.metrics();
  }

  recordCall(sample: HandoverSample): void {
    this.tracker.recordCall(sample);
  }

  noteRound(): void {
    this.tracker.noteRound();
  }

  get hasPending(): boolean {
    return this.pending !== null;
  }

  get inFlight(): boolean {
    return this.tracker.inFlight;
  }

  /**
   * Called at a turn boundary: if a gate is open and nothing is in flight, freeze the transcript and the living
   * note and let the background pass think. Returns true when a pass actually started.
   */
  maybeStart(messages: readonly ChatMessage[]): boolean {
    if (this.pending !== null) return false;
    const reason = this.tracker.gate();
    if (reason === null) return false;
    if (!this.tracker.begin()) return false;
    const snapshot = messages.map((message) => ({ ...message, ...(message.tool_calls === undefined ? {} : { tool_calls: [...message.tool_calls] }) }));
    const note = this.options.lifeNote.read();
    this.options.onEvent?.({
      type: "started",
      reason,
      snapshotLen: snapshot.length,
      noteRevision: note.revision,
      lastPromptTokens: this.tracker.lastPromptTokens,
      rollingMedianTtftMs: this.tracker.rollingMedianTtftMs,
    });
    this.work = this.run(snapshot, note, reason)
      .catch((error: unknown) => {
        this.tracker.release();
        this.options.onEvent?.({ type: "failed", error: error instanceof Error ? error.message : String(error) });
      })
      .finally(() => {
        this.work = null;
      });
    return true;
  }

  /** The finished draft, if there is one; the caller applies it at its own safe point. */
  takePending(): HandoverPlan | null {
    const plan = this.pending;
    this.pending = null;
    return plan;
  }

  /** Resolves when the running pass (if any) is over. Tests and a clean shutdown use it. */
  async whenSettled(): Promise<void> {
    while (this.work !== null) await this.work;
  }

  /**
   * The safe-point switch: write the new note and hand back the new context body, or keep the foreground's own
   * newer note and discard this stale draft. The caller owns the system prompt (it has to embed the newest note).
   */
  applyReady(messages: readonly ChatMessage[]): AppliedHandover | null {
    const plan = this.takePending();
    if (plan === null) return null;
    const current = this.options.lifeNote.read();
    if (current.revision !== plan.snapshotNoteRevision) {
      this.tracker.release();
      this.options.onEvent?.({
        type: "discarded",
        reason: "the foreground rewrote the living note while the background pass was running",
        snapshotNoteRevision: plan.snapshotNoteRevision,
        noteRevision: current.revision,
      });
      return { discarded: true, note: current, body: [], plan };
    }

    const note = this.options.lifeNote.write(plan.content);
    this.tracker.complete();
    const increments = messages.slice(plan.snapshotLen).filter((message) => message.role !== "system");
    const body = increments.length >= 2 ? increments : tailRounds(messages.slice(0, plan.snapshotLen), 4);
    const lean = stripStaleInspectRaw(body, 2);
    this.options.onEvent?.({ type: "applied", noteRevision: note.revision, messages: lean.length });
    return { discarded: false, note, body: lean, plan };
  }

  private async run(snapshot: ChatMessage[], note: LifeNoteState, reason: HandoverReason): Promise<void> {
    const submitted = { content: "" };
    const tools: AgentTool<object>[] = [
      {
        name: "submit_handover_note",
        label: "submit_handover_note",
        description: "提交整篇新版活笔记（Markdown 全文）。一次调用即可，提交后就结束。",
        parameters: {
          type: "object",
          properties: { content: { type: "string", description: "新版活笔记的完整 Markdown 全文" } },
          required: ["content"],
        },
        execute: async (_id, params) => {
          const record = typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {};
          submitted.content = typeof record.content === "string" ? record.content : "";
          return {
            content: [{ type: "text", text: JSON.stringify({ ok: true, chars: submitted.content.length }) }],
            details: { ok: true, chars: submitted.content.length },
          };
        },
      },
    ];

    const agent = new Agent({
      initialState: { model: this.options.model, thinkingLevel: "off", systemPrompt: HANDOVER_SYSTEM_PROMPT, tools },
      streamFn: this.options.streamFn,
      toolExecution: "sequential",
      finishTurn: (turn) => (turn.toolResults.length > 0 ? { action: "end" as const } : undefined),
    });
    let failure = "";
    agent.subscribe((event) => {
      if (event.type !== "agent_end") return;
      for (const message of event.messages) {
        if (message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")) {
          failure = message.errorMessage ?? "the handover model call failed";
        }
      }
    });

    const transcript = renderTranscript(snapshot, this.options.maxTranscriptChars ?? 60_000);
    const userMessage = [
      "## 旧活笔记",
      "",
      note.content.trim() === "" ? "（这一世还没有写过活笔记。）" : note.content.trim(),
      "",
      "## 这一段对话（从最近一次上下文换代到现在）",
      "",
      transcript === "" ? "（还没有对话。）" : transcript,
      "",
      "现在写出新版完整活笔记，并用 submit_handover_note 提交。",
    ].join("\n");

    try {
      await agent.prompt(userMessage);
      if (failure.length > 0) throw new Error(failure);
      const content = submitted.content.trim();
      if (content.length === 0) throw new Error("上下文整理没有提交新的活笔记");
      this.pending = { content, snapshotLen: snapshot.length, snapshotNoteRevision: note.revision, reason, at: this.clock() };
      this.options.onEvent?.({ type: "ready", noteChars: content.length, snapshotLen: snapshot.length });
    } catch (error) {
      this.tracker.release();
      this.options.onEvent?.({ type: "failed", error: error instanceof Error ? error.message : String(error) });
    }
  }

}

/** The compact view the operator log and `/status` carry. */
export function contextMetricsOf(runner: ContextHandoverRunner | null): ContextMetrics | null {
  return runner === null ? null : runner.metrics();
}

/** Rough size of one context, for logs. */
export function contextSize(messages: readonly ChatMessage[]): number {
  return estimateTokens(messages);
}
