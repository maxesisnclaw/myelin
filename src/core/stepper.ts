/**
 * Drives a `skills/<name>.js` generator: one `next()` per step, each under the sandbox budget,
 * with the 4 Hz guard reflex consulted *before* every syscall so a skill can never trade a life for a step.
 *
 * Two entry points, one implementation: `SkillStepper.execute()` runs a whole coroutine to completion,
 * `SkillStepDriver` hands out one step at a time so the real-time loop can pace a skill at its own tick
 * rate and check the guard between ticks.
 */
import type { EnvironmentAdapter, SyscallResult } from "./adapter";
import type { MindSandbox, SkillCursor } from "./sandbox";

const DEFAULT_MAX_STEPS = 500;

export interface Toast {
  text: string;
  kind: string;
}

export interface GuardDecision {
  interrupt?: boolean;
  reason?: string;
  action?: { name: string; params?: Record<string, unknown> } | null;
}

export interface StepperOptions {
  adapter: EnvironmentAdapter;
  sandbox: MindSandbox;
  /** Runs `reflex/guard.js` for the current view; its answer decides whether a syscall may proceed. */
  guardCheck: () => unknown;
  onToast?: (toast: Toast) => void;
  signal?: AbortSignal;
  maxSteps?: number;
}

export interface SkillRunResult {
  status: "done" | "interrupted" | "aborted" | "failed" | "limit";
  steps: number;
  toasts: Toast[];
  summary?: string;
  guardAction?: GuardDecision["action"];
  error?: string;
}

/** One advance of a coroutine, already parsed into the only four things a skill can do. */
export type SkillStep =
  | { kind: "toast"; toast: Toast }
  | { kind: "syscall"; syscall: { name: string; params: Record<string, unknown> } }
  | { kind: "done"; summary: string }
  | { kind: "failed"; error: string };

type SkillYield =
  | { kind: "syscall"; name: string; params?: Record<string, unknown> }
  | { kind: "toast"; text: string; toastKind?: string }
  | { kind: "done"; summary?: string };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asSyscall(value: unknown): { name: string; params: Record<string, unknown> } | null {
  if (!isRecord(value) || value.kind !== "syscall" || typeof value.name !== "string") return null;
  const params = isRecord(value.params) ? value.params : {};
  return { name: value.name, params };
}

function asToast(value: unknown): Toast | null {
  if (!isRecord(value) || value.kind !== "toast" || typeof value.text !== "string") return null;
  return { text: value.text, kind: typeof value.toastKind === "string" ? value.toastKind : "info" };
}

function asDone(value: unknown): { summary: string } | null {
  if (!isRecord(value) || value.kind !== "done") return null;
  return { summary: typeof value.summary === "string" ? value.summary : "" };
}

export function asGuard(value: unknown): GuardDecision | null {
  if (!isRecord(value)) return null;
  const decision: GuardDecision = {};
  if (value.interrupt === true) decision.interrupt = true;
  if (typeof value.reason === "string") decision.reason = value.reason;
  if (isRecord(value.action) && typeof value.action.name === "string") {
    decision.action = {
      name: value.action.name,
      params: isRecord(value.action.params) ? value.action.params : {},
    };
  } else {
    decision.action = null;
  }
  return decision;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One live coroutine. `next()` advances it exactly one `yield` and reports what that yield asked for;
 * the caller owns the guard check and the syscall, so the same step can be replayed by a test.
 */
export class SkillStepDriver {
  readonly name: string;
  private readonly cursor: SkillCursor;
  private closed = false;

  constructor(sandbox: MindSandbox, name: string, params: Record<string, unknown>) {
    this.name = name;
    this.cursor = sandbox.createSkill(name, params);
  }

  get finished(): boolean {
    return this.closed;
  }

  next(input: unknown): SkillStep {
    if (this.closed) return { kind: "failed", error: `skill ${this.name} has already finished` };
    let advance: { done: boolean; value: unknown };
    try {
      advance = this.cursor.advance(input);
    } catch (error) {
      this.dispose();
      return { kind: "failed", error: describe(error) };
    }
    if (advance.done) {
      const done = asDone(advance.value);
      this.dispose();
      return { kind: "done", summary: done?.summary ?? "" };
    }
    const yielded = advance.value;
    const toast = asToast(yielded);
    if (toast !== null) return { kind: "toast", toast };
    const done = asDone(yielded);
    if (done !== null) {
      this.dispose();
      return { kind: "done", summary: done.summary };
    }
    const syscall = asSyscall(yielded);
    if (syscall !== null) return { kind: "syscall", syscall };
    this.dispose();
    return { kind: "failed", error: `unexpected yield: ${JSON.stringify(yielded)}` };
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.cursor.dispose();
  }
}

export class SkillStepper {
  private readonly options: StepperOptions;

  constructor(options: StepperOptions) {
    this.options = options;
  }

  async execute(
    skillName: string,
    params: Record<string, unknown>,
    overrides: Partial<StepperOptions> = {},
  ): Promise<SkillRunResult> {
    const { adapter, sandbox, guardCheck, onToast, signal } = { ...this.options, ...overrides };
    const maxSteps = overrides.maxSteps ?? this.options.maxSteps ?? DEFAULT_MAX_STEPS;
    const abortSignal = signal ?? new AbortController().signal;
    const toasts: Toast[] = [];
    const driver = new SkillStepDriver(sandbox, skillName, params);
    let steps = 0;
    let input: unknown;

    try {
      for (;;) {
        if (abortSignal.aborted) return { status: "aborted", steps, toasts };
        if (steps >= maxSteps) {
          return { status: "limit", steps, toasts, error: `skill exceeded ${maxSteps} steps` };
        }
        const step = driver.next(input);
        steps += 1;

        if (step.kind === "failed") return { status: "failed", steps, toasts, error: step.error };
        if (step.kind === "done") return { status: "done", steps, toasts, summary: step.summary };
        if (step.kind === "toast") {
          toasts.push(step.toast);
          onToast?.(step.toast);
          input = undefined;
          continue;
        }

        const guard = asGuard(guardCheck());
        if (guard?.interrupt === true) {
          return { status: "interrupted", steps, toasts, guardAction: guard.action ?? null, summary: guard.reason ?? "" };
        }

        let result: SyscallResult;
        try {
          result = await adapter.invoke(step.syscall.name, step.syscall.params, abortSignal);
        } catch (error) {
          return { status: "failed", steps, toasts, error: describe(error) };
        }
        input = result;
      }
    } finally {
      driver.dispose();
    }
  }
}
