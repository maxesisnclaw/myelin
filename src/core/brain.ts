/**
 * L2: the slow loop that reads the world through the tools, writes the soft layer, and commits its own
 * changes. Nothing here knows what a game is — it receives an adapter, a mind repository, and the
 * environment's own primitive manual, and composes one system prompt out of exactly those.
 *
 * The loop itself is pi-agent-core's `Agent` (streaming, tool execution, interruption, transcript state);
 * the wire protocol is pi-ai's (OpenAI-compatible `/chat/completions`, adapted in `pi-runtime.ts`).
 * `fetchImpl` and `streamFn` are both injectable: the tests drive the whole loop offline with no network.
 *
 * This life's living note is mounted once into the first stable segment of the context (the leading system
 * prompt). Within one context generation it is never re-injected into `[现场]` messages; L2 reads and
 * rewrites it through `read_note` / `write_note`. A background handover (`context-handover.ts`) replaces the
 * context — and the anchor — at a safe turn boundary when the window or the latency says so.
 */
import { Agent, type AgentEvent, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonValue, Tool } from "@earendil-works/pi-ai";
import { contentText } from "@earendil-works/pi-ai";
import { brainToolsFor, executeBrainTool, type BrainToolDeps, type BrainToolSpec } from "./brain-tools";
import { ContextHandoverRunner, type ContextMetrics, type HandoverEvent } from "./context-handover";
import { LifeNote, type LifeNotePort, type LifeNoteState } from "./life-note";
import {
  buildModel,
  createOpenAIStreamFn,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  emptyUsage,
  estimateTokens,
  toChatMessages,
  toPiMessages,
  type BrainFetch,
  type ChatMessage,
  type LlmCallMetrics,
  type LlmConfig,
  type ParsedUsage,
  type TokenUsage,
} from "./pi-runtime";

export { estimateTokens, parseUsageDelta } from "./pi-runtime";
export type { BrainFetch, ChatMessage, LlmConfig, TokenUsage, ToolCall } from "./pi-runtime";

export interface FocusState {
  title: string;
  note: string;
  at: number;
}

export type BrainEvent =
  | { type: "content"; text: string }
  | { type: "tool"; name: string; ok: boolean; argsSummary?: string; resultSummary?: string }
  | { type: "usage"; usage: TokenUsage }
  /** One request's own tokens, for a 24 h ledger; `usage` stays the running total. */
  | { type: "usageDelta"; usage: { input: number; output: number; cacheRead: number; cacheWrite: number } }
  | { type: "focus"; focus: FocusState | null }
  | { type: "reply"; text: string; user?: string; question?: string }
  | { type: "error"; error: string };

export interface BrainHandoverOptions {
  softContextRatio?: number;
  hardContextRatio?: number;
  ttftThresholdMs?: number;
  sampleSize?: number;
  minTtftSamples?: number;
  cooldownRounds?: number;
  maxTranscriptChars?: number;
  onEvent?: (event: HandoverEvent) => void;
}

export interface BrainOptions {
  llm: LlmConfig;
  /** The adapter's own primitive manual, verbatim. */
  manual: string;
  tools: BrainToolDeps;
  fetchImpl?: BrainFetch;
  /** A ready-made pi-ai stream function (tests inject one; production builds one from `fetchImpl`). */
  streamFn?: StreamFn;
  /** The stream function the background handover uses; defaults to a second copy of the foreground one. */
  handoverStreamFn?: StreamFn;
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
  /** Route A scaffolding: when false, L1 JS modules are locked and L2 focuses on gameplay + knowledge/*.md. Defaults to true. */
  allowCodeEvolution?: boolean;
  clock?: () => number;
  /** This generation's living note; `file: null` is an in-memory page. */
  lifeNote?: LifeNotePort;
  /** The model's real window (default 1_000_000) and native output ceiling (default 384_000). */
  contextWindow?: number;
  maxOutputTokens?: number;
  handover?: BrainHandoverOptions;
  /** One measured model call: prompt tokens, time to first token, duration. */
  onLlmCall?: (metrics: LlmCallMetrics) => void;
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
    "Set the current multi-step macro objective shown to the audience (`title` = higher-level phase goal spanning multiple steps/areas, NOT the immediate micro-action; `note` = current concrete step or status), plus an optional reply to the latest viewer message. Call ONLY when the phase-level macro goal actually changes; NEVER call `set_focus` to write a running log or 'waiting' status when receiving `started`, `stale_turn_vs_active_guard`, or while waiting for an action/guard to finish.",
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
export function buildSystemPrompt(manual: string, allowCodeEvolution = true): string {
  if (!allowCodeEvolution) {
    return [
      "你是 Myelin 的慢思考层（大脑）：一个在实时世界里自主决策、专注玩好游戏的智能体。你的每一步都发生在观众眼前。",
      "",
      "## 世界原语手册",
      "",
      manual.trim(),
      "",
      "## 路线 A 运行模式（肌肉锁定、大脑专注决策）",
      "",
      "当前运行在路线 A 模式：L1 肌肉执行层（`lib/*`、`perception/*`、`reflex/*`、`skills/*`）已锁定，由工程侧保证可靠与物理安全底线。",
      "你不需要也不可以修改任何 JS 模块，也没有后台编码工程师。请把全部注意力放在「玩好游戏本身」：",
      "",
      "- **制定宏观与战术决策**：根据现场、地标、时间与状态规划路线、搜刮、战斗、避险、补给与过夜节奏；",
      "- **调用 L1 技能与原语**：用 `read_mind` 查看可用的 `skills/*.js` 与 `knowledge/*.md`；需要连贯肌肉动作时调 `run_skill`，急事或精细单步动作直接调 `call_syscall`；",
      "- **维护本世活笔记**：用 `read_note` / `write_note` 维护这一世的 `life-note.md`（大目标、坐标、路线条件、据点、物资位置与长期备忘，整篇读、整篇写）；",
      "- **沉淀跨世攻略**：用 `propose_module` 直接读写 `knowledge/*.md`（或用 `delete_module` 清理过时文档），把跨世代验证过的世界规律、踩坑记录和打法总结沉淀下来，供下一世继承。",
      "",
      "## 工具怎么用",
      "",
      "- `read_mind`：列出软仓中的 `skills/*.js` 与 `knowledge/*.md`，或读取其中任意文件了解技能参数与既有攻略。**新世开局最多先读 `knowledge/00_start_here_survival_rules.md`（按需再读最多 1–2 篇专题），禁止开局逐个通读历史 `gen*_fieldnotes.md` 流水账，拿到核心铁律后立刻行动起来。**",
      "- `inspect_raw`：每回合 `[现场]` 首行已实时内联坐标 `(x,y,z)`、室内外与房间名、体征、疼痛、伤情、最近 3 只僵尸与 pocket、8 方向净空、门窗状态、高价值容器物品 `#itemId` 与室内床位；**禁止再用 `inspect_raw` 重复查询已在 `[现场]` 出现的基础字段（如 `state.x`、`state.y`、`state.isOutside`、`state.roomName`、`state.bodyHealth`、`state.nearestZombies`）**，只在查看特定容器全部清单或全量背包明细时单次下钻；每回合优先直接下达行动指令（`run_skill`/`call_syscall`），不要连查多次原地发呆。",
      "- `read_note` / `write_note`：这一世的活笔记（`life-note.md`），只在上下文开头挂载一次；改完自己记住新版本，上下文换代时会以它为锚点。",
      "- `propose_module` / `delete_module`：同步提交并更新 `knowledge/*.md` 跨世攻略（仅限 `knowledge/*.md`，不可修改 JS 文件）。",
      "- `run_skill`：把一串连贯的物理执行动作交给已锁定的 L1 协程技能去跑，执行完毕或遇护栏打断时会来叫你。",
      "- `call_syscall`：直接调用一个原子环境原语；持续移动/战斗类原语会立刻返回 `started`，受 4Hz 安全护栏保护，结束或被打断会叫你。",
      "- `set_focus`：仅在阶段性宏观目标真正变化时更新：`title` 写跨区域或跨多步的阶段目标（不要写成眼前这一步的小动作，达成或转向再换），`note` 才写眼下正在做的具体这一步；`danmaku_reply` 用来回最近一条弹幕（`user` / `question` 从弹幕块里抄，`reply` 一句话，60 字以内）。**严禁在收到 `started`、`stale_turn_vs_active_guard` 或等待动作/护栏完成时调用 `set_focus` 写流水账或“等待中”。**",
      "",
      "## 写提交信息",
      "",
      "`commit_message` 是给直播间观众看的一句大白话中文：这次记下了什么经验、为什么。不要出现哈希、文件名、目录名、路径或任何内部术语。",
      "",
      "**重要交权铁律**：收到 `started` 或 `stale_turn_vs_active_guard` 后，**本回合立刻停止调用任何工具（包括 `set_focus` 和 `inspect_raw`），直接输出一句纯文本结束回合**，把控制权交回 4Hz 护栏。一次回合里可以连续调用多个工具：每次调用后你会拿到结果，再决定下一步。手上的事做完了就给一句话收尾。",
    ].join("\n");
  }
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
    "  **反射定位**：反射只负责轻量瞬时安全兜底（保持简短清晰），不要把长距离路线、复杂探索或大段经验注释塞进反射里跟高层抢控制权。",
    "- `skills/*.js`：参数化协程技能。`export const SKILL_META = { name, description, params }` 声明参数；",
    "  `export function* run(params, ctx)` 里用 `yield ctx.call(名字, 参数)` 调原子操作，",
    "  `yield ctx.emit(一句话, 种类)` 给观众打一行浮字（种类可用 act / gain / warn），`return ctx.done(总结)` 结束。",
    "  每次 yield 之间安全护栏都会检查一次，所以技能不需要自己处理打断。",
    "- `knowledge/*.md`：跨世代持久攻略与实测心得（纯 Markdown，不进 JS 沙盒）。跨世代验证过的世界规律、踩坑记录和打法总结写在这里，不要硬塞进代码注释里。",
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
    "- `read_note` / `write_note`：这一世的活笔记，一篇自由 Markdown。大目标、坐标、路线与通过条件、据点、",
    "  物资位置、长期备忘都写在这里——整篇读、整篇写（不是增量、不是压栈）。它只在上下文开头挂载一次，",
    "  所以你改完要自己记住新版本；下一段上下文换代时会用它当锚点。",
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

/** The system prompt with this life's living note mounted as the first stable segment (once per context). */
export function composeSystemPrompt(manual: string, note: LifeNoteState, allowCodeEvolution = true): string {
  const body = note.content.trim();
  return [
    buildSystemPrompt(manual, allowCodeEvolution),
    "",
    "## 本世活笔记（上下文锚点）",
    "",
    `下面是你这一世的笔记全文（挂载时是第 ${note.revision} 版）。它只在这里出现一次，用来稳定前缀；`,
    "要读最新版用 `read_note`，要改整篇用 `write_note`。",
    "",
    body.length > 0 ? body : "（还没有记录。大目标、坐标、路线条件、据点与备忘都写在这里。）",
  ].join("\n");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function summarizeToolPayload(value: unknown, maxLen = 200): string {
  if (value === undefined) return "";
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      text = JSON.stringify(value) ?? "";
    } catch {
      text = String(value);
    }
  }
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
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

export class Brain {
  private readonly options: BrainOptions;
  private readonly allowCodeEvolution: boolean;
  private readonly clock: () => number;
  private readonly maxToolRounds: number;
  private readonly compactThreshold: number;
  private readonly keepMessages: number;
  private readonly listeners = new Set<(event: BrainEvent) => void>();
  private readonly agent: Agent;
  private readonly lifeNote: LifeNotePort;
  private readonly handoverRunner: ContextHandoverRunner;
  private readonly pendingToolSummaries = new Map<string, { argsSummary: string; resultSummary: string }>();
  private usage: TokenUsage = emptyUsage();
  private currentFocus: FocusState | null = null;
  private pendingQuestion = "";
  private lastAssistant: AssistantMessage | null = null;
  private lastContent = "";
  private turnToolCalls = 0;
  private turnRounds = 0;
  private turnSignal: AbortSignal | null = null;

  constructor(options: BrainOptions) {
    this.options = options;
    this.allowCodeEvolution = options.allowCodeEvolution !== false;
    this.clock = options.clock ?? (() => Date.now());
    this.maxToolRounds = options.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
    this.compactThreshold = options.compactThresholdTokens ?? DEFAULT_COMPACT_TOKENS;
    this.keepMessages = Math.max(2, options.keepMessages ?? DEFAULT_KEEP_MESSAGES);
    this.lifeNote = options.lifeNote ?? new LifeNote({ file: null });

    const contextWindow = options.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    const maxOutputTokens = options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    const model = buildModel(options.llm, { contextWindow, maxOutputTokens });
    const baseStream = {
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(options.llm.apiKey === undefined ? {} : { apiKey: options.llm.apiKey }),
      ...(options.llm.headers === undefined ? {} : { headers: options.llm.headers }),
      ...(options.llm.temperature === undefined ? {} : { temperature: options.llm.temperature }),
      maxOutputTokens,
    };
    const streamFn =
      options.streamFn ??
      createOpenAIStreamFn({
        ...baseStream,
        onUsage: (delta) => this.accountUsage(delta),
        onMetrics: (metrics) => this.noteCall(metrics),
      });
    const handoverStreamFn =
      options.handoverStreamFn ??
      createOpenAIStreamFn({
        ...baseStream,
        onUsage: (delta) => this.accountUsage(delta),
      });

    this.handoverRunner = new ContextHandoverRunner({
      contextWindow,
      lifeNote: this.lifeNote,
      model,
      streamFn: handoverStreamFn,
      ...(options.handover?.softContextRatio === undefined ? {} : { softContextRatio: options.handover.softContextRatio }),
      ...(options.handover?.hardContextRatio === undefined ? {} : { hardContextRatio: options.handover.hardContextRatio }),
      ...(options.handover?.ttftThresholdMs === undefined ? {} : { ttftThresholdMs: options.handover.ttftThresholdMs }),
      ...(options.handover?.sampleSize === undefined ? {} : { sampleSize: options.handover.sampleSize }),
      ...(options.handover?.minTtftSamples === undefined ? {} : { minTtftSamples: options.handover.minTtftSamples }),
      ...(options.handover?.cooldownRounds === undefined ? {} : { cooldownRounds: options.handover.cooldownRounds }),
      ...(options.handover?.maxTranscriptChars === undefined ? {} : { maxTranscriptChars: options.handover.maxTranscriptChars }),
      ...(options.handover?.onEvent === undefined ? {} : { onEvent: options.handover.onEvent }),
      onLlmCall: (metrics) => options.onLlmCall?.(metrics),
      clock: this.clock,
    });

    const note = this.lifeNote.read();
    this.agent = new Agent({
      initialState: {
        model,
        thinkingLevel: "off",
        systemPrompt: composeSystemPrompt(options.manual, note, this.allowCodeEvolution),
        tools: this.agentTools(options.allowDirectPropose ?? false),
      },
      streamFn,
      toolExecution: "sequential",
      finishTurn: (turn) => {
        if (turn.toolResults.length > 0) this.turnRounds += 1;
        if (this.turnRounds >= this.maxToolRounds) return { action: "end" as const };
        return undefined;
      },
    });
    this.agent.subscribe((event) => this.handleEvent(event));
  }

  get messages(): ChatMessage[] {
    return toChatMessages(this.agent.state.messages);
  }

  get tokens(): TokenUsage {
    return { ...this.usage };
  }

  get focus(): FocusState | null {
    return this.currentFocus;
  }

  /** The living note this generation keeps; the runtime reads it for a review turn. */
  get note(): LifeNotePort {
    return this.lifeNote;
  }

  /** Real window / latency numbers for `runtime.jsonl` and `/status`. */
  get contextMetrics(): ContextMetrics {
    return this.handoverRunner.metrics();
  }

  /** Resolves when a background handover pass (if one is out) has finished. */
  async whenHandoverSettled(): Promise<void> {
    await this.handoverRunner.whenSettled();
  }

  /** Abort any in-flight model/tool turn cleanly (used before a death review, directive, or generation reset). */
  abortCurrent(): void {
    this.agent.abort();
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
    if (turnSignal.aborted) {
      return { content: "", toolCalls: 0, rounds: 0, usage: this.tokens, aborted: true };
    }

    // the idle turn boundary: a finished background handover switches context here, before anything moves
    this.applyPendingHandover();
    this.compactIfNeeded();

    const allowDirectPropose = overrides.allowDirectPropose ?? this.options.allowDirectPropose ?? false;
    this.agent.state.tools = this.agentTools(allowDirectPropose);
    this.beginTurn(turnSignal);

    const onAbort = (): void => this.agent.abort();
    turnSignal.addEventListener("abort", onAbort, { once: true });
    try {
      await this.agent.prompt(`${input.trigger}\n\n[现场] ${input.situation}`.trim());
    } catch (error) {
      this.emit({ type: "error", error: describe(error) });
      throw new BrainError(describe(error));
    } finally {
      turnSignal.removeEventListener("abort", onAbort);
      this.endTurn();
    }

    const last = this.lastAssistant;
    if (turnSignal.aborted || last?.stopReason === "aborted") {
      return { content: this.lastContent, toolCalls: this.turnToolCalls, rounds: this.turnRounds, usage: this.tokens, aborted: true };
    }
    if (last !== null && last.stopReason === "error") {
      throw new BrainError(last.errorMessage ?? "the model call failed");
    }
    return {
      content: this.lastContent,
      toolCalls: this.turnToolCalls,
      rounds: this.turnRounds,
      usage: this.tokens,
      aborted: false,
    };
  }

  /** A new generation starts with an empty head and a blank living note: the system prompt and the focus survive. */
  resetHistory(): void {
    this.lifeNote.clear();
    const note = this.lifeNote.read();
    this.pendingQuestion = "";
    this.agent.state.messages = toPiMessages(
      [{ role: "system", content: composeSystemPrompt(this.options.manual, note, this.allowCodeEvolution) }],
      this.currentTools(),
    );
  }

  /** A human (or the HUD) said something: it becomes the next turn's trigger and the danmaku question. */
  async directive(text: string, situation: string, signal?: AbortSignal): Promise<BrainTurnResult> {
    this.pendingQuestion = text.trim();
    return this.runOnce({ trigger: `观众发来一条指令：${text.trim()}`, situation }, signal);
  }

  private beginTurn(signal: AbortSignal): void {
    this.turnSignal = signal;
    this.lastAssistant = null;
    this.lastContent = "";
    this.turnToolCalls = 0;
    this.turnRounds = 0;
  }

  private endTurn(): void {
    this.turnSignal = null;
    this.handoverRunner.noteRound();
    this.handoverRunner.maybeStart(this.messages);
  }

  private toolSpecs(allowDirectPropose: boolean): BrainToolSpec[] {
    return [...brainToolsFor(allowDirectPropose, this.allowCodeEvolution), SET_FOCUS_TOOL];
  }

  private currentTools(): Tool[] {
    return this.agent.state.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
  }

  private agentTools(allowDirectPropose: boolean): AgentTool[] {
    return this.toolSpecs(allowDirectPropose).map((spec) => ({
      name: spec.name,
      label: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      execute: async (id, params) => {
        const args = asRecord(params) ?? {};
        const result = await this.runToolCall(spec.name, args, allowDirectPropose);
        const ok = asRecord(result)?.ok !== false;
        this.pendingToolSummaries.set(id, {
          argsSummary: summarizeToolPayload(args, 200),
          resultSummary: summarizeToolPayload(result, 200),
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) ?? "null" }],
          details: (result ?? null) as JsonValue,
          ...(ok ? {} : { isError: true }),
        };
      },
    }));
  }

  private async runToolCall(name: string, args: Record<string, unknown>, allowDirectPropose: boolean): Promise<unknown> {
    if (name === "set_focus") return this.applyFocus(args);
    return executeBrainTool(name, args, {
      ...this.options.tools,
      lifeNote: this.lifeNote,
      allowDirectPropose: allowDirectPropose || !this.allowCodeEvolution,
      allowCodeEvolution: this.allowCodeEvolution,
      ...(this.turnSignal === null ? {} : { signal: this.turnSignal }),
    });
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

  private handleEvent(event: AgentEvent): void {
    if (event.type === "message_end") {
      const message = event.message;
      if (message.role !== "assistant") return;
      this.lastAssistant = message;
      const text = contentText(message.content).trim();
      if (text.length > 0) {
        this.lastContent = text;
        this.emit({ type: "content", text });
      }
      return;
    }
    if (event.type === "tool_execution_end") {
      this.turnToolCalls += 1;
      const summary = this.pendingToolSummaries.get(event.toolCallId);
      this.pendingToolSummaries.delete(event.toolCallId);
      this.emit({
        type: "tool",
        name: event.toolName,
        ok: event.isError !== true,
        argsSummary: summary?.argsSummary ?? "",
        resultSummary: summary?.resultSummary ?? summarizeToolPayload(event.result, 200),
      });
    }
  }

  private noteCall(metrics: LlmCallMetrics): void {
    this.usage.calls += 1;
    this.handoverRunner.recordCall({ promptTokens: metrics.promptTokens, ttftMs: metrics.ttftMs });
    this.options.onLlmCall?.(metrics);
    this.emit({ type: "usage", usage: this.tokens });
  }

  private accountUsage(delta: ParsedUsage): void {
    this.usage.input += delta.input;
    this.usage.output += delta.output;
    this.usage.cacheRead += delta.cacheRead;
    this.usage.cacheWrite += delta.cacheWrite;
    this.emit({ type: "usageDelta", usage: delta });
  }

  /**
   * The safe point: a finished background draft becomes the new context, or is dropped when the foreground
   * rewrote the note in the meantime. The anchor is rebuilt from the newest note, never from a stale draft.
   */
  private applyPendingHandover(): void {
    if (!this.handoverRunner.hasPending) return;
    const applied = this.handoverRunner.applyReady(this.messages);
    if (applied === null || applied.discarded) return;
    this.setMessages([
      { role: "system", content: composeSystemPrompt(this.options.manual, applied.note, this.allowCodeEvolution) },
      ...applied.body,
    ]);
  }

  private setMessages(messages: ChatMessage[]): void {
    this.agent.state.messages = toPiMessages(messages, this.currentTools());
  }

  /** Fold everything older than the newest `keepMessages` into one summary line. Synchronous and lossless enough. */
  compactIfNeeded(): void {
    const history = this.messages;
    if (estimateTokens(history) <= this.compactThreshold) return;
    if (history.length <= this.keepMessages + 1) return;
    const system = history[0];
    if (system === undefined || system.role !== "system") return;
    const rest = history.slice(1);
    const cut = rest.length - this.keepMessages;
    if (cut <= 0) return;
    const older = rest.slice(0, cut);
    const kept = rest.slice(cut);
    const lines: string[] = ["[更早的对话已压缩，只保留要点]"];
    for (const message of older) {
      const line = summarize(message);
      if (line.length > 0) lines.push(`- ${line}`);
    }
    this.setMessages([system, { role: "user", content: lines.join("\n") }, ...kept]);
  }

  private emit(event: BrainEvent): void {
    this.options.onEvent?.(event);
    for (const listener of this.listeners) listener(event);
  }
}
