/**
 * The environment boundary. Nothing in this file knows what a game, a browser or a robot arm is:
 * an adapter reports raw observations and performs atomic syscalls, and that is the whole contract.
 */

/** One honest read of the environment. `data` is whatever the adapter's world contains, untrimmed. */
export interface RawSnapshot {
  t: number;
  seq: number;
  data: Record<string, unknown>;
}

export type SyscallStatus = {
  ok: boolean;
  data?: unknown;
  error?: string;
};

export type SyscallResult = SyscallStatus;

/** A syscall the adapter can perform, described well enough to be handed to a model as a tool. */
export interface SyscallSpec {
  name: string;
  description: string;
  paramsSchema: Record<string, unknown>;
  /**
   * The call keeps acting for seconds (walking, holding a stance). The runtime starts it without awaiting
   * and keeps the 4 Hz guard alive; the caller is woken when it ends or is preempted.
   */
  longRunning?: boolean;
}

/** A commit in the soft-layer repository, shaped for a heads-up display. */
export interface HudCommitEvent {
  sha: string;
  shortSha: string;
  message: string;
  files: string[];
  kind: "add" | "update" | "revert";
  at: number;
}

export interface EnvironmentAdapter {
  readonly name: string;
  readonly syscalls: readonly SyscallSpec[];
  /**
   * The environment's own primitive manual: what its raw state contains and what each atomic syscall does.
   * It is spliced into the thinking layer's system prompt verbatim; it must describe mechanisms, never tactics.
   */
  readonly manual?: string;
  raw(): Promise<RawSnapshot>;
  invoke(syscall: string, params: Record<string, unknown>, signal: AbortSignal): Promise<SyscallResult>;
  /** Safe stop: leave the world in a resting state. Optional for environments with no motion. */
  stop?(): Promise<void>;
}
