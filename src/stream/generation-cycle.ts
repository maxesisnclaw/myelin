/**
 * The generation cycle: one life, its death, the review L2 runs on the way out, the standby countdown, and the
 * new world that starts after it.
 *
 * The ledger (`data/generations.json`) is the only durable memory of the cycle, and it starts at generation 1:
 * `{ version: 1, generation: 1, runs: [], lastDeath: null }`. Nothing from another install is read or migrated.
 *
 * The order at a death is deliberate: the run is frozen and written first (so a crash in the middle of a
 * respawn can never lose a life), then L2 gets the last minute of telemetry plus the current module list and may
 * commit what it learned, then the stream cuts to standby for 30 seconds while the character leaves the world,
 * then the new save is created and the cycle resumes with an empty head.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ActivitySummary } from "./activity-tracker";

export interface GenerationRun {
  generation: number;
  saveName: string;
  startedAt: number;
  endedAt: number;
  /** How long the life lasted, in milliseconds. */
  aliveMs: number;
  /** Days survived by the game's own counter. */
  gameDays: number;
  zombieKills: number;
  cause: string;
  activity?: ActivitySummary;
}

export interface GenerationDeath {
  generation: number;
  cause: string;
  at: number;
  aliveMs: number;
  gameDays: number;
  zombieKills: number;
}

export interface LedgerData {
  version: 1;
  generation: number;
  runs: GenerationRun[];
  lastDeath: GenerationDeath | null;
}

export interface GenerationView {
  generation: number;
  dead: boolean;
  countdownEndsAt: number | null;
  remainingSec: number | null;
  lastDeath: GenerationDeath | null;
}

export interface WorldHealth {
  ok: boolean;
  inGame: boolean;
  gameState: string | null;
  playerDead: boolean;
  zombieKills: number;
}

/** The part of the game the cycle drives. `PzAdapter` implements it; a test substitutes an object. */
export interface WorldPort {
  health(): Promise<WorldHealth>;
  safeLogout(reason: string): Promise<{ ok: boolean; finalState?: string }>;
  newSingleplayer(request: { saveName: string; preset?: string }): Promise<{ ok: boolean; note?: string }>;
  clickToStart(): Promise<{ ok: boolean; stillLoading?: boolean; note?: string }>;
  skipTos?(): Promise<{ ok: boolean; note?: string }>;
}

/** One frame of the last minute, kept for the cross-generation review. */
export interface GenerationObservation {
  at: number;
  playerDead: boolean;
  name: string;
  gameDay: number;
  gameTime: string;
  zombieKills: number;
  summary: string;
  vitals: Record<string, unknown>;
  /** Read from the raw body: the wound that most likely ended the life. */
  deathCause: string;
}

export interface GenerationReview {
  generation: number;
  cause: string;
  aliveMs: number;
  gameDays: number;
  zombieKills: number;
  /** The last minute, one line per two seconds. */
  telemetry: string;
  activity?: ActivitySummary;
}

export interface GenerationCycleOptions {
  /** `data/` — `generations.json` lives directly in it. */
  dataDir: string;
  world: WorldPort;
  /** L2's cross-generation turn; it may commit into the mind repository. */
  review: (packet: GenerationReview) => Promise<unknown>;
  /** Current generation activity summary, frozen into `generations.json` and review packet on death. */
  activitySummary?: () => ActivitySummary | undefined;
  /** Called after the new character stands in the world, before the loop resumes: reset L2 history and `mem`. */
  onStart?: () => void | Promise<void>;
  /** The maintenance doorbell: a run that ended far too early. */
  onRunEnded?: (run: GenerationRun, recent: GenerationRun[]) => void;
  /** Standby cut and the respawn announcement, for the HUD and the log. */
  onEvent?: (event: { kind: "death" | "respawn" | "started"; view: GenerationView; detail: string }) => void;
  log?: (event: string, data?: Record<string, unknown>) => void;
  now?: () => number;
  /** How long the standby card counts down. */
  standbyMs?: number;
  /** Preset handed to `new_singleplayer`. */
  preset?: string;
  loadingTimeoutMs?: number;
  inGameTimeoutMs?: number;
  /** How long a death waits for L2's review before the respawn goes on without it. */
  reviewGraceMs?: number;
  clickAttempts?: number;
  clickRetryMs?: number;
}

export const STANDBY_MS = 30_000;
export const MAX_RUNS = 64;
export const SAVE_PREFIX = "myelin-pz-gen-";

export const saveNameOf = (generation: number): string => `${SAVE_PREFIX}${generation}`;

function freshLedger(): LedgerData {
  return { version: 1, generation: 1, runs: [], lastDeath: null };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The ledger on disk: it loads what is there, repairs what is not, and never invents a generation. */
export class GenerationLedger {
  private readonly file: string;
  private data: LedgerData;

  constructor(file: string) {
    this.file = file;
    this.data = this.load();
  }

  private load(): LedgerData {
    if (!existsSync(this.file)) {
      const created = freshLedger();
      this.write(created);
      return created;
    }
    try {
      const parsed = asRecord(JSON.parse(readFileSync(this.file, "utf8")));
      if (parsed === null) throw new Error("ledger is not an object");
      const generation = typeof parsed.generation === "number" && parsed.generation >= 1 ? Math.floor(parsed.generation) : 1;
      const runs = Array.isArray(parsed.runs) ? (parsed.runs.filter((run) => asRecord(run) !== null) as GenerationRun[]) : [];
      const lastDeath = asRecord(parsed.lastDeath) as unknown as GenerationDeath | null;
      return { version: 1, generation, runs: runs.slice(-MAX_RUNS), lastDeath: lastDeath ?? null };
    } catch {
      const repaired = freshLedger();
      this.write(repaired);
      return repaired;
    }
  }

  private write(data: LedgerData): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  }

  get generation(): number {
    return this.data.generation;
  }

  get runs(): readonly GenerationRun[] {
    return this.data.runs;
  }

  get lastDeath(): GenerationDeath | null {
    return this.data.lastDeath;
  }

  /** Freeze one life. A repeated death of the same generation replaces its row instead of duplicating it. */
  recordDeath(run: GenerationRun): GenerationDeath {
    const kept = this.data.runs.filter((entry) => entry.generation !== run.generation);
    this.data.runs = [...kept, run].sort((left, right) => left.generation - right.generation).slice(-MAX_RUNS);
    const death: GenerationDeath = {
      generation: run.generation,
      cause: run.cause,
      at: run.endedAt,
      aliveMs: run.aliveMs,
      gameDays: run.gameDays,
      zombieKills: run.zombieKills,
    };
    this.data.lastDeath = death;
    this.write(this.data);
    return death;
  }

  /** The new world is standing: the counter moves and only then is the ledger written. */
  advance(generation: number): void {
    this.data.generation = generation;
    this.write(this.data);
  }

  toJSON(): LedgerData {
    return this.data;
  }
}

export class GenerationCycle {
  readonly ledger: GenerationLedger;
  private readonly options: GenerationCycleOptions;
  private readonly now: () => number;
  private readonly log: (event: string, data?: Record<string, unknown>) => void;
  private readonly standbyMs: number;

  private startedAt: number;
  private countdownEndsAt: number | null = null;
  private respawning = false;
  private preLogout: Promise<{ ok: boolean; finalState?: string }> | null = null;
  private reviewDone: Promise<void> | null = null;
  private samples: GenerationObservation[] = [];
  private lastSampleAt = 0;
  private lastObservation: GenerationObservation | null = null;

  constructor(options: GenerationCycleOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => undefined);
    this.standbyMs = options.standbyMs ?? STANDBY_MS;
    this.ledger = new GenerationLedger(join(options.dataDir, "generations.json"));
    this.startedAt = this.now();
  }

  get generation(): number {
    return this.ledger.generation;
  }

  get dead(): boolean {
    return this.countdownEndsAt !== null;
  }

  /** The record the standby card and `/status` show. */
  view(): GenerationView {
    const ends = this.countdownEndsAt;
    return {
      generation: this.ledger.generation,
      dead: ends !== null,
      countdownEndsAt: ends,
      remainingSec: ends === null ? null : Math.max(0, Math.ceil((ends - this.now()) / 1000)),
      lastDeath: this.ledger.lastDeath,
    };
  }

  status(): GenerationView {
    return this.view();
  }

  /** Every fast-loop tick. Death is detected here, once, and the whole exit starts from it. */
  observe(observation: GenerationObservation): void {
    this.lastObservation = observation;
    if (this.now() - this.lastSampleAt >= 2_000) {
      this.samples.push(observation);
      this.lastSampleAt = observation.at;
      const cutoff = observation.at - 60_000;
      this.samples = this.samples.filter((entry) => entry.at >= cutoff);
    }
    if (observation.playerDead && this.countdownEndsAt === null && !this.respawning) this.beginDeath(observation);
  }

  /**
   * Health-poll fallback: once the character dies, `/state` may stop answering before the fast loop reads `playerDead`,
   * while `/health` still reports `playerDead: true`. Reuse the last frame captured before death and start the countdown.
   */
  observeHealth(health: WorldHealth): void {
    if (!health.playerDead || this.countdownEndsAt !== null || this.respawning) return;
    const prev = this.lastObservation;
    const obs: GenerationObservation = prev
      ? { ...prev, at: this.now(), playerDead: true, zombieKills: Math.max(prev.zombieKills, health.zombieKills ?? 0) }
      : {
          at: this.now(),
          playerDead: true,
          name: "Myelin",
          gameDay: 1,
          gameTime: "",
          zombieKills: health.zombieKills ?? 0,
          summary: "",
          vitals: {},
          deathCause: "角色阵亡",
        };
    this.beginDeath(obs);
  }

  /** Called on a timer (and by the tests): the countdown ends and the new world is made. */
  async tick(): Promise<void> {
    const ends = this.countdownEndsAt;
    if (ends === null || this.respawning || this.now() < ends) return;
    this.respawning = true;
    try {
      await this.respawn();
    } catch (error) {
      this.log("generation_respawn_failed", { error: error instanceof Error ? error.message : String(error) });
      // do not spin: try once more a minute later
      this.countdownEndsAt = this.now() + 60_000;
    } finally {
      this.respawning = false;
    }
  }

  /** True while a respawn is in flight (the loop must stay quiet). */
  get busy(): boolean {
    return this.respawning;
  }

  /** A death found by the cycle. Public so a test can drive the whole exit without a world. */
  beginDeath(observation: GenerationObservation): GenerationView {
    if (this.countdownEndsAt !== null) return this.view();
    const endedAt = this.now();
    const generation = this.ledger.generation;
    const activity = this.options.activitySummary?.();
    const run: GenerationRun = {
      generation,
      saveName: saveNameOf(generation),
      startedAt: this.startedAt,
      endedAt,
      aliveMs: Math.max(0, endedAt - this.startedAt),
      gameDays: observation.gameDay,
      zombieKills: observation.zombieKills,
      cause: observation.deathCause,
      ...(activity === undefined ? {} : { activity }),
    };
    this.ledger.recordDeath(run);
    this.log("generation_death", { generation, cause: run.cause, aliveMs: run.aliveMs, gameDays: run.gameDays });
    this.options.onRunEnded?.(run, [...this.ledger.runs]);

    const packet: GenerationReview = {
      generation,
      cause: run.cause,
      aliveMs: run.aliveMs,
      gameDays: run.gameDays,
      zombieKills: run.zombieKills,
      telemetry: this.telemetryText(),
      ...(activity === undefined ? {} : { activity }),
    };
    this.reviewDone = Promise.resolve()
      .then(() => this.options.review(packet))
      .then(() => {
        this.log("generation_review_done", { generation });
      })
      .catch((error: unknown) => {
        this.log("generation_review_failed", { generation, error: error instanceof Error ? error.message : String(error) });
      });

    this.countdownEndsAt = endedAt + this.standbyMs;
    this.options.onEvent?.({ kind: "death", view: this.view(), detail: run.cause });
    this.log("generation_countdown", { generation, endsAt: this.countdownEndsAt, standbyMs: this.standbyMs });

    // leave the dead world now, while the audience is on the standby card: the logout takes ~20 s
    this.preLogout = this.safeLogout(`generation ${generation} is dead`);
    return this.view();
  }

  private telemetryText(): string {
    if (this.samples.length === 0) return "（没有采到遥测）";
    return this.samples
      .map((entry) => {
        const vitals = Object.entries(entry.vitals)
          .slice(0, 6)
          .map(([key, value]) => `${key} ${String(value)}`)
          .join(" ");
        return `- 第 ${entry.gameDay} 天 ${entry.gameTime} ${entry.name} ${entry.summary} ${vitals}`.trim();
      })
      .join("\n");
  }

  private async safeLogout(reason: string): Promise<{ ok: boolean; finalState?: string }> {
    try {
      return await this.options.world.safeLogout(reason);
    } catch (error) {
      this.log("generation_logout_failed", { error: error instanceof Error ? error.message : String(error) });
      return { ok: false };
    }
  }

  private async respawn(): Promise<void> {
    const next = this.ledger.generation + 1;
    const saveName = saveNameOf(next);
    this.options.onEvent?.({ kind: "respawn", view: this.view(), detail: saveName });
    this.log("generation_respawn_begin", { generation: next, saveName });

    // L2's review may still be writing code; give it a moment, then go on without it
    const review = this.reviewDone;
    this.reviewDone = null;
    if (review !== null) {
      await Promise.race([review, new Promise<void>((done) => setTimeout(done, this.options.reviewGraceMs ?? 60_000))]);
    }

    const early = this.preLogout;
    this.preLogout = null;

    const health = await this.options.world.health().catch(() => null);
    let needLogout = false;
    let skipCreate = false;
    let skipClick = false;

    if (health?.inGame && !health.playerDead) {
      skipCreate = true;
      skipClick = true;
    } else if (health?.gameState === "GameLoadingState") {
      skipCreate = true;
    } else if (health?.gameState === "TermsOfServiceState") {
      if (this.options.world.skipTos) {
        const skipped = await this.options.world.skipTos();
        this.log("generation_respawn_skip_tos", { ok: skipped.ok, note: skipped.note ?? "" });
        await this.waitFor(predicate(this.options.world, (h) => h.gameState === "MainScreenState"), 20_000);
      }
    } else if (health?.gameState === "MainScreenState") {
      // already at main screen: skip safeLogout and create the next world directly
    } else {
      needLogout = true;
    }

    if (needLogout) {
      let logout = early !== null ? await early : await this.safeLogout(`generation ${this.ledger.generation} is dead`);
      if (early !== null && !logout.ok) logout = await this.safeLogout(`generation ${this.ledger.generation} is dead (retry)`);
      this.log("generation_respawn_logout", { ok: logout.ok, finalState: logout.finalState });

      const postHealth = await this.options.world.health().catch(() => null);
      if (postHealth?.inGame && !postHealth.playerDead) {
        skipCreate = true;
        skipClick = true;
      } else if (postHealth?.gameState === "GameLoadingState") {
        skipCreate = true;
      } else if (postHealth?.gameState === "TermsOfServiceState" && this.options.world.skipTos) {
        const skipped = await this.options.world.skipTos();
        this.log("generation_respawn_skip_tos", { ok: skipped.ok, note: skipped.note ?? "" });
        await this.waitFor(predicate(this.options.world, (h) => h.gameState === "MainScreenState"), 20_000);
      }
    }

    if (!skipCreate) {
      const created = await this.options.world.newSingleplayer({ saveName, preset: this.options.preset });
      this.log("generation_respawn_created", { saveName, ok: created.ok, note: created.note ?? "" });
      if (!created.ok) throw new Error(`new_singleplayer refused: ${created.note ?? "no reason"}`);
    }

    if (!skipClick) {
      await this.clickWhenReady();
      const inGame = await this.waitFor(predicate(this.options.world, (h) => h.inGame), this.options.inGameTimeoutMs ?? 240_000);
      if (!inGame) throw new Error("the new character never reached the world");
    }

    this.startedAt = this.now();
    this.samples = [];
    this.lastSampleAt = 0;
    this.lastObservation = null;
    this.ledger.advance(next);
    this.countdownEndsAt = null;
    await this.options.onStart?.();
    this.options.onEvent?.({ kind: "started", view: this.view(), detail: saveName });
    this.log("generation_started", { generation: next, saveName });
  }

  /**
   * The loading screen appears before the world is ready and refuses the click with `still_loading`; retry while
   * the game keeps saying so, and give up quietly if it never accepts (the in-game wait reports the failure).
   */
  private async clickWhenReady(): Promise<void> {
    const delay = this.options.clickRetryMs ?? 2_000;
    const attempts = Math.max(1, this.options.clickAttempts ?? 60);
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let clicked: { ok: boolean; stillLoading?: boolean; note?: string };
      try {
        clicked = await this.options.world.clickToStart();
      } catch (error) {
        const note = error instanceof Error ? error.message : String(error);
        this.log("generation_respawn_click_retry", { attempts: attempt, note });
        if (delay > 0) await new Promise<void>((done) => setTimeout(done, delay));
        continue;
      }
      if (clicked.ok) {
        this.log("generation_respawn_clicked", { attempts: attempt });
        return;
      }
      if (!clicked.stillLoading) {
        const health = await this.options.world.health().catch(() => null);
        if (health?.inGame) {
          this.log("generation_respawn_clicked", { attempts: attempt, note: "already_in_game" });
          return;
        }
        if (clicked.note !== "not_loading") {
          this.log("generation_respawn_click_failed", { attempts: attempt, note: clicked.note ?? "" });
          return;
        }
      }
      if (delay > 0) await new Promise<void>((done) => setTimeout(done, delay));
    }
    this.log("generation_respawn_click_exhausted", { attempts });
  }

  private async waitFor(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
    const deadline = this.now() + timeoutMs;
    while (this.now() < deadline) {
      if (await check()) return true;
      await new Promise<void>((done) => setTimeout(done, 2_000));
    }
    return false;
  }

  /** The last observation's vitals, for a status page; null before the first tick. */
  get last(): GenerationObservation | null {
    return this.lastObservation;
  }
}

function predicate(world: WorldPort, accept: (health: WorldHealth) => boolean): () => Promise<boolean> {
  return async () => {
    try {
      const health = await world.health();
      return health.ok && accept(health);
    } catch {
      return false;
    }
  };
}
