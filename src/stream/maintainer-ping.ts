/**
 * The maintenance doorbell: one Intake POST to the same `pz-agent:ping` channel the previous install rings, with a
 * short machine-written reason and nothing else.
 *
 * Who presses it, and why:
 *  - the generation cycle, when three lives in a row ended inside ten minutes — the world is beating the agent in a
 *    way that self-editing is not fixing on its own;
 *  - the runtime, when three failures in a row went unrecovered (the loop kept faulting with nothing coming back).
 *
 * The bearer token rides in the `Authorization` header and nowhere else: not in a log line, not in `/status`.
 */

export interface PingConfig {
  /** Intake endpoint; null = the doorbell only logs. */
  url: string | null;
  tag: string;
  token: string | null;
  cooldownMs: number;
}

export const DEFAULT_PING_TAG = "pz-agent:ping";
export const EARLY_DEATH_MS = 10 * 60_000;
export const EARLY_DEATH_STREAK = 3;
export const CRASH_STREAK = 3;
const PING_TIMEOUT_MS = 5_000;

export function loadPingConfig(read: (key: string) => string | undefined): PingConfig {
  const first = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = read(key)?.trim();
      if (value) return value;
    }
    return undefined;
  };
  const seconds = Number(first("MYELIN_PING_COOLDOWN_SEC", "PZ_PING_COOLDOWN_SEC") ?? 600);
  return {
    url: first("MYELIN_PING_URL", "PZ_PING_URL") ?? null,
    tag: first("MYELIN_PING_TAG", "PZ_PING_TAG") ?? DEFAULT_PING_TAG,
    token: first("MYELIN_PING_TOKEN", "PZ_PING_TOKEN") ?? null,
    cooldownMs: Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : 600_000,
  };
}

export interface MaintainerPingStatus {
  enabled: boolean;
  count: number;
  lastAt: number | null;
  lastReason: string | null;
  cooldownSec: number;
  earlyDeathStreak: number;
  crashStreak: number;
}

export type PingOutcome = "sent" | "cooldown" | "no_url";

export interface MaintainerPingOptions {
  config: PingConfig;
  /** The live room (or `singleplayer` when there is none), never a credential. */
  roomId: () => number | string | null;
  log?: (event: string, data?: Record<string, unknown>) => void;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
}

export class MaintainerPing {
  private count = 0;
  private lastAt: number | null = null;
  private lastReason: string | null = null;
  private earlyStreak = 0;
  private crashes = 0;
  private seq = 0;
  private readonly log: (event: string, data?: Record<string, unknown>) => void;
  private readonly fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  private readonly now: () => number;

  constructor(private readonly options: MaintainerPingOptions) {
    this.log = options.log ?? (() => undefined);
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? (() => Date.now());
  }

  /** Rings, unless the cooldown still holds. Never throws and never waits for the network. */
  trigger(reason: string, bypassCooldown = false): PingOutcome {
    const at = this.now();
    const { config } = this.options;
    if (!bypassCooldown && this.lastAt !== null && at - this.lastAt < config.cooldownMs) {
      this.log("maintainer_ping", { sent: false, outcome: "cooldown" });
      return "cooldown";
    }
    this.lastAt = at;
    this.lastReason = reason.slice(0, 120);
    this.count += 1;
    if (config.url === null) {
      this.log("maintainer_ping", { sent: false, outcome: "no_url", reason: this.lastReason });
      return "no_url";
    }
    void this.send(config.url, at, this.lastReason);
    return "sent";
  }

  /** A life ended: three in a row under ten minutes is a pattern, not bad luck. */
  noteRunEnded(aliveMs: number): void {
    this.earlyStreak = aliveMs < EARLY_DEATH_MS ? this.earlyStreak + 1 : 0;
    if (this.earlyStreak >= EARLY_DEATH_STREAK) {
      this.trigger(`连续 ${this.earlyStreak} 代存活不足 10 分钟，需要人工排查`);
      this.earlyStreak = 0;
    }
  }

  /** One unrecovered failure (no successful tick since the last one). Three in a row press the bell. */
  noteCrash(kind: string): void {
    this.crashes += 1;
    if (this.crashes >= CRASH_STREAK) {
      this.trigger(`连续 ${this.crashes} 次未恢复的故障：${kind}`.slice(0, 100));
      this.crashes = 0;
    }
  }

  noteRecovered(): void {
    this.crashes = 0;
  }

  status(): MaintainerPingStatus {
    return {
      enabled: this.options.config.url !== null,
      count: this.count,
      lastAt: this.lastAt,
      lastReason: this.lastReason,
      cooldownSec: Math.round(this.options.config.cooldownMs / 1000),
      earlyDeathStreak: this.earlyStreak,
      crashStreak: this.crashes,
    };
  }

  private async send(url: string, at: number, reason: string): Promise<void> {
    const { config } = this.options;
    this.seq += 1;
    const room = this.options.roomId();
    const body = {
      source: "myelin",
      tag: config.tag,
      messageId: `myelin-ping-${at}-${this.seq}`,
      occurredAt: at,
      conversation: {
        type: "live",
        targetId: room === null || room === "" ? "singleplayer" : String(room),
        displayName: "Myelin Live",
      },
      sender: { id: "myelin", name: "Myelin" },
      kind: "text",
      text: `ping · ${reason}`.slice(0, 400),
    };
    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(config.token !== null ? { Authorization: `Bearer ${config.token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(PING_TIMEOUT_MS),
      });
      this.log("maintainer_ping", { sent: true, outcome: response.ok ? "ok" : "http_error", status: response.status });
    } catch (error) {
      // only the error class: a fetch message may quote the url
      this.log("maintainer_ping", { sent: true, outcome: "failed", error: error instanceof Error ? error.name : "error" });
    }
  }
}
