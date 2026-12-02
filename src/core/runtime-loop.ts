/**
 * The fast loop. 4 Hz, always: read the world, project it, guard it, act on it, and step a running
 * coroutine exactly one yield at a time. The slow loop (L2) is woken by events and works on top of this
 * without ever blocking it.
 *
 * Faults are contained per slot: one module that keeps throwing is rolled back on its own and nothing
 * else on the board is touched.
 */
import type { EnvironmentAdapter, HudCommitEvent, RawSnapshot, SyscallStatus } from "./adapter";
import type { Brain, BrainTurnResult, FocusState, TokenUsage } from "./brain";
import { moduleKindOf, type MindSandbox } from "./sandbox";
import { SkillStepDriver, asGuard } from "./stepper";
import type { MindRepo } from "./mind-repo";

export interface ToastLine {
  id: string;
  text: string;
  kind: string;
  at: number;
}

export interface HudCommit {
  message: string;
  repoDisplay: string;
  at: number;
}

export interface MacroGoal {
  title: string;
  note: string;
  at: number;
}

export interface DanmakuReply {
  user: string;
  question: string;
  reply: string;
  at: number;
}

export interface ModuleHealth {
  path: string;
  healthy: boolean;
  consecutiveFaults: number;
  totalFaults: number;
  lastMs: number;
  lastError: string | null;
}

export interface ActiveSkill {
  name: string;
  steps: number;
  since: number;
}

export interface RuntimeSnapshot {
  t: number;
  tick: number;
  seq: number;
  running: boolean;
  thinking: boolean;
  world: string;
  summaryText: string;
  vitals: Record<string, unknown>;
  focus: FocusState | null;
  macroGoal: MacroGoal | null;
  activeSkill: ActiveSkill | null;
  lastAction: string | null;
  tokens: TokenUsage;
  modules: ModuleHealth[];
  toasts: ToastLine[];
  commits: HudCommit[];
  danmaku: DanmakuReply | null;
}

export type RuntimeEvent =
  | { type: "snapshot"; snapshot: RuntimeSnapshot }
  | { type: "actionToast"; toast: ToastLine }
  | { type: "commitEvent"; commit: HudCommit }
  | { type: "macroGoal"; goal: MacroGoal | null }
  | { type: "vitals"; vitals: Record<string, unknown> }
  | { type: "activeSkill"; skill: ActiveSkill | null }
  | { type: "tokenCost"; cost: TokenUsage }
  | { type: "danmaku"; reply: DanmakuReply }
  | { type: "error"; error: string };

export interface RuntimeLoopOptions {
  adapter: EnvironmentAdapter;
  mind: MindRepo;
  /** What the audience sees as the public repository behind the commits. */
  repoDisplay: string;
  tickMs?: number;
  /** How many times in a row one slot may throw before that single file is rolled back. */
  maxConsecutiveFaults?: number;
  /** Wall-clock ceiling for one slot call (the sandbox has its own 5 ms budget inside it). */
  moduleTimeoutMs?: number;
  /** Wall-clock ceiling for one adapter read or one syscall; adapters have their own transport timeouts. */
  adapterTimeoutMs?: number;
  /** The same action is not re-sent within this window. */
  actionInertiaMs?: number;
  /** Wake L2 on its own after this much quiet; 0 disables the heartbeat. */
  brainIntervalMs?: number;
  maxToasts?: number;
  maxCommits?: number;
  onEvent?: (event: RuntimeEvent) => void;
  clock?: () => number;
}

interface ViewFrame {
  summaryText: string;
  signals: Record<string, unknown>;
}

interface Action {
  name: string;
  params: Record<string, unknown>;
}

const REFLEX_ORDER = ["guard", "tactics", "motion", "idle"] as const;
const SLOT_PERCEPTION = "perception/view.js";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asView(value: unknown): ViewFrame | null {
  const record = asRecord(value);
  if (record === null) return null;
  const signals = asRecord(record.signals) ?? {};
  return { summaryText: typeof record.summaryText === "string" ? record.summaryText : "", signals };
}

function asAction(decision: Record<string, unknown> | null): Action | null {
  if (decision === null) return null;
  const action = asRecord(decision.action);
  if (action === null || typeof action.name !== "string" || action.name.length === 0) return null;
  return { name: action.name, params: asRecord(action.params) ?? {} };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`exceeded ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export class RuntimeLoop {
  private readonly options: RuntimeLoopOptions;
  private readonly clock: () => number;
  private readonly listeners = new Set<(event: RuntimeEvent) => void>();
  private readonly health = new Map<string, ModuleHealth>();
  private readonly toasts: ToastLine[] = [];
  private readonly commits: HudCommit[] = [];
  private readonly abort = new AbortController();

  private brain: Brain | null = null;
  private detachBrain: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private thinking = false;
  private brainPending: Promise<void> | null = null;
  private queuedWake: string | null = null;
  private lastWakeAt = 0;

  private lastRaw: RawSnapshot | null = null;
  private view: ViewFrame | null = null;
  private memory: Record<string, unknown> = {};
  private focus: FocusState | null = null;
  private lastAction: string | null = null;
  private lastDispatch: { key: string; at: number } | null = null;
  private danmaku: DanmakuReply | null = null;

  private skill: { driver: SkillStepDriver; name: string; steps: number; since: number } | null = null;
  private pendingInput: unknown = null;

  private tickCount = 0;
  private seq = 0;
  private ticking = false;
  private toastSeq = 0;

  constructor(options: RuntimeLoopOptions) {
    this.options = options;
    this.clock = options.clock ?? (() => Date.now());
    this.mind.onCommit((event) => this.handleCommit(event));
  }

  get mind(): MindRepo {
    return this.options.mind;
  }

  get adapter(): EnvironmentAdapter {
    return this.options.adapter;
  }

  get tickMs(): number {
    return this.options.tickMs ?? 250;
  }

  get latest(): RawSnapshot | null {
    return this.lastRaw;
  }

  attachBrain(brain: Brain): void {
    this.detachBrain?.();
    this.brain = brain;
    this.detachBrain = brain.subscribe((event) => {
      if (event.type === "focus") {
        this.focus = event.focus;
        this.emit({ type: "macroGoal", goal: this.macroGoal() });
      }
      if (event.type === "usage") this.emit({ type: "tokenCost", cost: event.usage });
      if (event.type === "reply") {
        this.danmaku = { user: "观众", question: brain.takeQuestion(), reply: event.text, at: this.clock() };
        this.emit({ type: "danmaku", reply: this.danmaku });
      }
    });
  }

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): void {
    if (this.timer !== null) return;
    this.ensureSandbox();
    this.running = true;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickMs);
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.running = false;
    this.skill?.driver.dispose();
    this.skill = null;
    this.abort.abort("runtime stopped");
  }

  /** One fast-loop beat. Public so a test (or a manual soak) can drive the loop without a wall clock. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.ensureSandbox();
      const raw = await this.runSlot("adapter", () => this.options.adapter.raw(), false, this.options.adapterTimeoutMs ?? 8000);
      if (raw !== null) this.lastRaw = raw;
      if (this.lastRaw === null) return;

      const view = await this.runSlot(SLOT_PERCEPTION, () => this.ensureSandbox().runPerception(this.lastRaw!.data));
      const frame = asView(view);
      if (frame !== null) {
        this.view = frame;
        this.emit({ type: "vitals", vitals: this.vitals() });
      }
      this.tickCount += 1;

      if (this.skill !== null) {
        await this.advanceSkill();
      } else {
        await this.runReflexChain();
      }

      this.maybeWakeL2();
      this.emit({ type: "snapshot", snapshot: this.getState() });
    } finally {
      this.ticking = false;
    }
  }

  getState(): RuntimeSnapshot {
    return {
      t: this.clock(),
      tick: this.tickCount,
      seq: this.seq,
      running: this.running,
      thinking: this.thinking,
      world: this.options.adapter.name,
      summaryText: this.view?.summaryText ?? "",
      vitals: this.vitals(),
      focus: this.focus,
      macroGoal: this.macroGoal(),
      activeSkill: this.activeSkill(),
      lastAction: this.lastAction,
      tokens: this.brain?.tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 },
      modules: [...this.health.values()].map((entry) => ({ ...entry })),
      toasts: [...this.toasts],
      commits: [...this.commits],
      danmaku: this.danmaku,
    };
  }

  /** Run one L2 turn right now and wait for it (a human directive, or a test). */
  async runTurn(trigger: string): Promise<BrainTurnResult | null> {
    const brain = this.brain;
    if (brain === null) return null;
    return brain.runOnce({ trigger, situation: this.situationText() });
  }

  async directive(text: string): Promise<BrainTurnResult | null> {
    const brain = this.brain;
    if (brain === null) return null;
    this.queuedWake = null;
    this.thinking = true;
    try {
      return await brain.directive(text, this.situationText(), this.abort.signal);
    } finally {
      this.thinking = false;
    }
  }

  /** Wake L2 in the background. A wake that lands while L2 is busy is folded into one more turn. */
  wakeL2(reason: string): void {
    if (this.brain === null) return;
    if (this.thinking) {
      this.queuedWake = reason;
      return;
    }
    this.lastWakeAt = this.clock();
    this.thinking = true;
    const task = this.runTurn(reason)
      .then(() => undefined)
      .catch((error: unknown) => {
        this.emit({ type: "error", error: describe(error) });
      })
      .finally(() => {
        this.thinking = false;
        this.brainPending = null;
        const queued = this.queuedWake;
        this.queuedWake = null;
        if (queued !== null) this.wakeL2(queued);
      });
    this.brainPending = task;
  }

  /** Wait for a background L2 turn (tests, and a clean shutdown). */
  async whenBrainIdle(): Promise<void> {
    while (this.brainPending !== null) {
      const pending = this.brainPending;
      await pending;
      if (this.brainPending === pending) this.brainPending = null;
    }
  }

  /** Start a coroutine skill. The fast loop then advances it one yield per tick. */
  startSkill(name: string, params: Record<string, unknown> = {}): Record<string, unknown> {
    if (this.skill !== null) {
      this.skill.driver.dispose();
      this.skill = null;
    }
    const sandbox = this.ensureSandbox();
    const meta = sandbox.skillMeta(name);
    const driver = new SkillStepDriver(sandbox, name, params);
    this.skill = { driver, name, steps: 0, since: this.clock() };
    this.pendingInput = null;
    this.emit({ type: "activeSkill", skill: this.activeSkill() });
    return { ok: true, status: "started", skill: name, meta };
  }

  private async advanceSkill(): Promise<void> {
    const session = this.skill;
    if (session === null) return;
    const raw = this.lastRaw;

    const guard = raw === null ? null : await this.runSlot("reflex/guard.js", () =>
      this.ensureSandbox().runReflex("guard", this.view, raw.data, this.memory));
    const decision = asGuard(guard);
    if (decision?.interrupt === true) {
      session.driver.dispose();
      this.skill = null;
      this.pendingInput = null;
      this.emit({ type: "activeSkill", skill: null });
      if (decision.action != null) await this.dispatch({ name: decision.action.name, params: decision.action.params ?? {} });
      this.pushToast(`打断：${decision.reason ?? "有更要紧的事"}`, "warn");
      this.wakeL2(`刚打断了一个技能（${decision.reason ?? "被安全护栏抢占"}），接手处理。`);
      return;
    }

    const step = session.driver.next(this.pendingInput);
    this.pendingInput = null;
    session.steps += 1;
    this.emit({ type: "activeSkill", skill: this.activeSkill() });

    if (step.kind === "toast") {
      this.pushToast(step.toast.text, step.toast.kind);
      return;
    }
    if (step.kind === "failed") {
      this.skill = null;
      this.emit({ type: "activeSkill", skill: null });
      this.noteFault(`skills/${session.name}.js`, new Error(step.error), 0);
      this.wakeL2(`技能 ${session.name} 跑到一半出错停下了：${step.error}。看看源码哪里写错了。`);
      return;
    }
    if (step.kind === "done") {
      this.skill = null;
      this.emit({ type: "activeSkill", skill: null });
      this.wakeL2(`技能 ${session.name} 跑完了：${step.summary || "没有总结"}。`);
      return;
    }

    const result = await this.runSlot(`syscall:${step.syscall.name}`, () =>
      this.options.adapter.invoke(step.syscall.name, step.syscall.params, this.abort.signal), false, this.options.adapterTimeoutMs ?? 8000);
    this.pendingInput = result ?? { ok: false, error: "the action did not go through" };
    this.lastAction = `${step.syscall.name} ${JSON.stringify(step.syscall.params)}`;
  }

  private async runReflexChain(): Promise<void> {
    const raw = this.lastRaw;
    if (raw === null || this.view === null) return;
    const sandbox = this.ensureSandbox();
    for (const slot of REFLEX_ORDER) {
      if (!sandbox.hasReflex(slot)) continue;
      const decision = asRecord(
        await this.runSlot(`reflex/${slot}.js`, () => sandbox.runReflex(slot, this.view, raw.data, this.memory)),
      );
      if (decision === null) continue;
      const action = asAction(decision);
      if (action !== null) {
        await this.dispatch(action);
        return;
      }
      if (decision.interrupt === true && typeof decision.reason === "string") {
        this.pushToast(`打断：${decision.reason}`, "warn");
        return;
      }
    }
  }

  private async dispatch(action: Action): Promise<SyscallStatus | null> {
    const key = `${action.name} ${JSON.stringify(action.params)}`;
    const now = this.clock();
    const inertia = this.options.actionInertiaMs ?? 2000;
    if (this.lastDispatch !== null && this.lastDispatch.key === key && now - this.lastDispatch.at < inertia) return null;
    this.lastDispatch = { key, at: now };
    this.lastAction = `${action.name} ${JSON.stringify(action.params)}`;
    const result = await this.runSlot(`syscall:${action.name}`, () =>
      this.options.adapter.invoke(action.name, action.params, this.abort.signal), false, this.options.adapterTimeoutMs ?? 8000);
    return result;
  }

  private maybeWakeL2(): void {
    const interval = this.options.brainIntervalMs ?? 20000;
    if (interval <= 0 || this.brain === null || this.thinking) return;
    if (this.skill !== null) return;
    if (this.clock() - this.lastWakeAt < interval) return;
    this.wakeL2("有一会儿没做事了：看一眼现场，决定下一步做什么；改代码也行，继续跑也行。");
  }

  private async runSlot<T>(
    slot: string,
    work: () => T | Promise<T>,
    revertable = true,
    timeoutMs = this.options.moduleTimeoutMs ?? 2000,
  ): Promise<T | null> {
    const started = this.clock();
    try {
      const value = await withTimeout(Promise.resolve().then(work), timeoutMs);
      const health = this.healthOf(slot);
      health.lastMs = Math.round((this.clock() - started) * 100) / 100;
      health.consecutiveFaults = 0;
      health.healthy = true;
      health.lastError = null;
      return value;
    } catch (error) {
      this.noteFault(slot, error, this.clock() - started, revertable);
      return null;
    }
  }

  private noteFault(slot: string, error: unknown, elapsedMs: number, revertable = true): void {
    const health = this.healthOf(slot);
    health.totalFaults += 1;
    health.consecutiveFaults += 1;
    health.lastMs = Math.round(elapsedMs * 100) / 100;
    health.lastError = describe(error);
    const limit = this.options.maxConsecutiveFaults ?? 3;
    health.healthy = health.consecutiveFaults < limit;
    if (health.consecutiveFaults < limit) return;
    health.consecutiveFaults = 0;

    if (!revertable || moduleKindOf(slot) === null) {
      this.pushToast("有一处代码反复出错，暂时跳过它", "warn");
      return;
    }
    try {
      this.options.mind.revertFile(slot, `连续 ${limit} 次运行出错：${health.lastError}`);
      health.healthy = true;
    } catch (revertError) {
      this.pushToast("有一处代码反复出错，暂时跳过它", "warn");
      health.lastError = `${health.lastError}; rollback refused: ${describe(revertError)}`;
    }
  }

  private ensureSandbox(): MindSandbox {
    try {
      return this.options.mind.sandbox;
    } catch (error) {
      return this.options.mind.open();
    }
  }

  private healthOf(slot: string): ModuleHealth {
    const existing = this.health.get(slot);
    if (existing !== undefined) return existing;
    const fresh: ModuleHealth = { path: slot, healthy: true, consecutiveFaults: 0, totalFaults: 0, lastMs: 0, lastError: null };
    this.health.set(slot, fresh);
    return fresh;
  }

  private vitals(): Record<string, unknown> {
    const signals = this.view?.signals ?? {};
    return asRecord(signals.vitals) ?? {};
  }

  private macroGoal(): MacroGoal | null {
    if (this.focus === null) return null;
    return { title: this.focus.title, note: this.focus.note, at: this.focus.at };
  }

  private activeSkill(): ActiveSkill | null {
    if (this.skill === null) return null;
    return { name: this.skill.name, steps: this.skill.steps, since: this.skill.since };
  }

  private situationText(): string {
    const summary = this.view?.summaryText ?? "还没有读到现场";
    const vitals = this.vitals();
    const parts = Object.entries(vitals)
      .filter(([, value]) => value !== null && value !== undefined)
      .map(([key, value]) => `${key} ${String(value)}`);
    const vitalsText = parts.length > 0 ? `（${parts.join("，")}）` : "";
    const skillText = this.skill === null ? "现在没有在跑技能" : `正在跑技能 ${this.skill.name}，第 ${this.skill.steps} 步`;
    return `${summary}${vitalsText}；${skillText}。`;
  }

  private handleCommit(event: HudCommitEvent): void {
    const hud: HudCommit = { message: event.message, repoDisplay: this.options.repoDisplay, at: event.at };
    this.commits.unshift(hud);
    const limit = this.options.maxCommits ?? 20;
    if (this.commits.length > limit) this.commits.length = limit;
    this.emit({ type: "commitEvent", commit: hud });
  }

  private pushToast(text: string, kind: string): void {
    const toast: ToastLine = {
      id: `toast-${(this.toastSeq += 1)}-${this.clock()}`,
      text,
      kind,
      at: this.clock(),
    };
    this.toasts.unshift(toast);
    const limit = this.options.maxToasts ?? 20;
    if (this.toasts.length > limit) this.toasts.length = limit;
    this.emit({ type: "actionToast", toast });
  }

  private emit(event: RuntimeEvent): void {
    this.seq += 1;
    this.options.onEvent?.(event);
    for (const listener of this.listeners) listener(event);
  }
}
