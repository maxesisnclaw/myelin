/**
 * Short-horizon black-box recorder for the fast loop.
 *
 * Captures the last window (default 30 s) of perception transitions, reflex decisions, skill lifecycle,
 * and syscall outcomes so a cross-generation review can see the exact causal chain right before an ending,
 * instead of guessing from 2-second vital snapshots alone.
 */

export type FlightEventKind = "frame" | "reflex" | "syscall" | "skill";

export interface FlightEntry {
  at: number;
  kind: FlightEventKind;
  detail: string;
}

export interface FlightRecorderOptions {
  windowMs?: number;
  maxEntries?: number;
  clock?: () => number;
}

const DEFAULT_WINDOW_MS = 30_000;
const DEFAULT_MAX_ENTRIES = 160;
const DEFAULT_MAX_RENDERED = 60;
const FRAME_DEDUP_MS = 2_000;
const REFLEX_DEDUP_MS = 1_000;

export class FlightRecorder {
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private readonly clock: () => number;
  private entries: FlightEntry[] = [];
  private lastFrame: { text: string; at: number } | null = null;
  private lastReflex: { text: string; at: number } | null = null;

  constructor(options: FlightRecorderOptions = {}) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.clock = options.clock ?? (() => Date.now());
  }

  record(kind: FlightEventKind, detail: string, at = this.clock()): void {
    const clean = detail.replace(/\s+/g, " ").trim();
    if (clean.length === 0) return;

    if (kind === "frame") {
      if (this.lastFrame !== null && this.lastFrame.text === clean && at - this.lastFrame.at < FRAME_DEDUP_MS) return;
      this.lastFrame = { text: clean, at };
    } else if (kind === "reflex") {
      if (this.lastReflex !== null && this.lastReflex.text === clean && at - this.lastReflex.at < REFLEX_DEDUP_MS) return;
      this.lastReflex = { text: clean, at };
    }

    this.entries.push({ at, kind, detail: clean.length > 220 ? `${clean.slice(0, 219)}…` : clean });
    this.prune(at);
  }

  snapshot(windowMs = this.windowMs, now = this.clock(), maxLines = DEFAULT_MAX_RENDERED): string {
    const cutoff = now - windowMs;
    const recent = this.entries.filter((entry) => entry.at >= cutoff && entry.at <= now);
    if (recent.length === 0) return "（无黑盒轨迹记录）";
    const anchor = recent[recent.length - 1]!.at;
    const clipped = recent.length > maxLines ? recent.slice(-maxLines) : recent;
    return clipped
      .map((entry) => {
        const offsetSec = ((entry.at - anchor) / 1000).toFixed(1);
        return `[${offsetSec}s] [${entry.kind}] ${entry.detail}`;
      })
      .join("\n");
  }

  clear(): void {
    this.entries = [];
    this.lastFrame = null;
    this.lastReflex = null;
  }

  get size(): number {
    return this.entries.length;
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs * 2;
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.filter((entry) => entry.at >= cutoff).slice(-this.maxEntries);
    }
  }
}
