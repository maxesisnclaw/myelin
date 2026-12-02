/**
 * Drives a `skills/<name>.js` generator: one `next()` per step, each under the sandbox budget,
 * with the 4 Hz guard reflex consulted *before* every syscall so a skill can never trade a life for a step.
 */
import type { EnvironmentAdapter, SyscallResult } from "./adapter";
import type { MindSandbox } from "./sandbox";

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

type SkillYield =
  | { kind: "syscall"; name: string; params?: Record<string, unknown> }
  | { kind: "toast"; text: string; toastKind?: string }
  | { kind: "done"; summary?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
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

function asGuard(value: unknown): GuardDecision | null {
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
    const cursor = sandbox.createSkill(skillName, params);
    let steps = 0;
    let input: unknown;

    try {
      for (;;) {
        if (abortSignal.aborted) return { status: "aborted", steps, toasts };
        if (steps >= maxSteps) {
          return { status: "limit", steps, toasts, error: `skill exceeded ${maxSteps} steps` };
        }
        const advance = cursor.advance(input);
        steps += 1;

        if (advance.done) {
          const done = asDone(advance.value);
          return { status: "done", steps, toasts, summary: done?.summary ?? "" };
        }

        const yielded = advance.value as SkillYield;
        const toast = asToast(yielded);
        if (toast !== null) {
          toasts.push(toast);
          onToast?.(toast);
          input = undefined;
          continue;
        }

        const done = asDone(yielded);
        if (done !== null) return { status: "done", steps, toasts, summary: done.summary };

        const syscall = asSyscall(yielded);
        if (syscall === null) {
          return { status: "failed", steps, toasts, error: `unexpected yield: ${JSON.stringify(yielded)}` };
        }

        const guard = asGuard(guardCheck());
        if (guard?.interrupt === true) {
          return { status: "interrupted", steps, toasts, guardAction: guard.action ?? null, summary: guard.reason ?? "" };
        }

        let result: SyscallResult;
        try {
          result = await adapter.invoke(syscall.name, syscall.params, abortSignal);
        } catch (error) {
          return { status: "failed", steps, toasts, error: error instanceof Error ? error.message : String(error) };
        }
        input = result;
      }
    } catch (error) {
      return { status: "failed", steps, toasts, error: error instanceof Error ? error.message : String(error) };
    } finally {
      cursor.dispose();
    }
  }
}
