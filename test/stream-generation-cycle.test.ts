import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GenerationCycle,
  GenerationLedger,
  saveNameOf,
  type GenerationObservation,
  type GenerationReview,
  type WorldHealth,
  type WorldPort,
} from "../src/stream/generation-cycle";

const dirs: string[] = [];

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "myelin-gen-"));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function observation(over: Partial<GenerationObservation> = {}): GenerationObservation {
  return {
    at: 0,
    playerDead: true,
    name: "Lena",
    gameDay: 3,
    gameTime: "19:17",
    zombieKills: 4,
    summary: "生命 0% 室内 厨房",
    vitals: { 生命: "0%" },
    deathCause: "被咬伤（感染）",
    ...over,
  };
}

class FakeWorld implements WorldPort {
  inGame = true;
  logouts = 0;
  created: string[] = [];
  clicks = 0;
  stillLoading = 0;
  skipTos?: () => Promise<{ ok: boolean; note?: string }>;

  async health(): Promise<WorldHealth> {
    return { ok: true, inGame: this.inGame, gameState: this.inGame ? "IngameState" : "MainMenu", playerDead: false, zombieKills: 0 };
  }

  async safeLogout(_reason: string): Promise<{ ok: boolean; finalState?: string }> {
    this.logouts += 1;
    this.inGame = false;
    return { ok: true, finalState: "MainMenu" };
  }

  async newSingleplayer(request: { saveName: string }): Promise<{ ok: boolean }> {
    this.created.push(request.saveName);
    return { ok: true };
  }

  async clickToStart(): Promise<{ ok: boolean; stillLoading?: boolean; note?: string }> {
    this.clicks += 1;
    if (this.stillLoading > 0) {
      this.stillLoading -= 1;
      return { ok: false, stillLoading: true, note: "still_loading" };
    }
    this.inGame = true;
    return { ok: true };
  }
}

describe("generation ledger", () => {
  test("a fresh install starts at generation 1 with the four columns the contract names", () => {
    const dir = dataDir();
    const ledger = new GenerationLedger(join(dir, "generations.json"));
    expect(ledger.generation).toBe(1);
    expect(ledger.runs).toEqual([]);
    expect(ledger.lastDeath).toBeNull();
    expect(JSON.parse(readFileSync(join(dir, "generations.json"), "utf8"))).toEqual({
      version: 1,
      generation: 1,
      runs: [],
      lastDeath: null,
    });
    expect(saveNameOf(1)).toBe("myelin-pz-gen-1");
    expect(saveNameOf(7)).toBe("myelin-pz-gen-7");
  });

  test("a damaged file is repaired to a fresh generation 1 instead of the daemon failing to boot", () => {
    const dir = dataDir();
    writeFileSync(join(dir, "generations.json"), "{not json", "utf8");
    const ledger = new GenerationLedger(join(dir, "generations.json"));
    expect(ledger.generation).toBe(1);
    expect(ledger.lastDeath).toBeNull();
  });

  test("advancing writes the new number to disk", () => {
    const dir = dataDir();
    const ledger = new GenerationLedger(join(dir, "generations.json"));
    ledger.advance(2);
    const reread = new GenerationLedger(join(dir, "generations.json"));
    expect(reread.generation).toBe(2);
  });
});

describe("generation cycle", () => {
  test("a death is frozen in the ledger at once, with cause, duration, day and kills", async () => {
    const dir = dataDir();
    let clock = 1_000_000;
    const events: string[] = [];
    const reviews: GenerationReview[] = [];
    const cycle = new GenerationCycle({
      dataDir: dir,
      world: new FakeWorld(),
      review: async (packet) => {
        reviews.push(packet);
      },
      now: () => clock,
      onEvent: (event) => events.push(event.kind),
    });
    // the life started when the cycle was built
    clock += 12 * 60_000;
    cycle.observe(observation({ at: clock }));
    await new Promise<void>((done) => setTimeout(done, 0));
    expect(cycle.dead).toBe(true);
    expect(cycle.view().remainingSec).toBe(30);
    expect(cycle.ledger.runs).toHaveLength(1);
    expect(cycle.ledger.runs[0]).toMatchObject({
      generation: 1,
      saveName: "myelin-pz-gen-1",
      aliveMs: 12 * 60_000,
      gameDays: 3,
      zombieKills: 4,
      cause: "被咬伤（感染）",
    });
    expect(cycle.ledger.lastDeath?.generation).toBe(1);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.cause).toBe("被咬伤（感染）");
    expect(events).toEqual(["death"]);

    // repeating the observation during the countdown does not record a second death
    cycle.observe(observation({ at: clock + 1_000 }));
    expect(cycle.ledger.runs).toHaveLength(1);
  });

  test("the countdown ends, the new save is made, and the cycle moves to generation 2 with an empty head", async () => {
    const dir = dataDir();
    let clock = 5_000_000;
    const world = new FakeWorld();
    let starts = 0;
    const cycle = new GenerationCycle({
      dataDir: dir,
      world,
      review: async () => undefined,
      onStart: () => {
        starts += 1;
      },
      now: () => clock,
    });

    cycle.observe(observation({ at: clock }));
    clock += 29_000;
    await cycle.tick();
    expect(world.created).toEqual([]); // still counting down

    clock += 2_000;
    await cycle.tick();
    expect(world.logouts).toBe(1);
    expect(world.created).toEqual(["myelin-pz-gen-2"]);
    expect(starts).toBe(1);
    expect(cycle.generation).toBe(2);
    expect(cycle.dead).toBe(false);

    const persisted = new GenerationLedger(join(dir, "generations.json"));
    expect(persisted.generation).toBe(2);
    expect(persisted.runs[0]?.generation).toBe(1);
  });

  test("a still-loading click is retried until the game accepts it", async () => {
    const dir = dataDir();
    let clock = 0;
    const world = new FakeWorld();
    world.stillLoading = 2;
    const cycle = new GenerationCycle({
      dataDir: dir,
      world,
      review: async () => undefined,
      now: () => clock,
      clickAttempts: 5,
      clickRetryMs: 0,
    });
    cycle.observe(observation({ at: clock }));
    clock = 30_000;
    await cycle.tick();
    expect(world.clicks).toBe(3);
    expect(cycle.generation).toBe(2);
  });

  test("the ledger survives a daemon restart: a second cycle picks the generation up where it was", () => {
    const dir = dataDir();
    const first = new GenerationLedger(join(dir, "generations.json"));
    first.recordDeath({
      generation: 1,
      saveName: "myelin-pz-gen-1",
      startedAt: 0,
      endedAt: 60_000,
      aliveMs: 60_000,
      gameDays: 1,
      zombieKills: 2,
      cause: "失血过多",
    });
    first.advance(2);
    const again = new GenerationLedger(join(dir, "generations.json"));
    expect(again.generation).toBe(2);
    expect(again.lastDeath?.cause).toBe("失血过多");
  });

  test("observeHealth triggers death and countdown even if /state stopped answering on death", () => {
    const dir = dataDir();
    let clock = 10_000;
    const world = new FakeWorld();
    const cycle = new GenerationCycle({
      dataDir: dir,
      world,
      review: async () => undefined,
      now: () => clock,
      standbyMs: 30_000,
    });
    cycle.observe(observation({ at: clock, playerDead: false, gameDay: 2, zombieKills: 3, deathCause: "伤势过重" }));
    clock = 15_000;
    cycle.observeHealth({ ok: true, inGame: true, gameState: "IngameState", playerDead: true, zombieKills: 4 });
    const view = cycle.view();
    expect(view.dead).toBe(true);
    expect(view.countdownEndsAt).toBe(45_000);
    expect(view.remainingSec).toBe(30);
    expect(view.lastDeath?.gameDays).toBe(2);
    expect(view.lastDeath?.zombieKills).toBe(4);
  });

  test("respawn retries through early not_loading until GameLoadingState accepts clickToStart", async () => {
    const dir = dataDir();
    let clock = 0;
    const world = new FakeWorld();
    let clickCalls = 0;
    const origClick = world.clickToStart.bind(world);
    world.clickToStart = async () => {
      clickCalls += 1;
      if (clickCalls === 1) return { ok: false, stillLoading: false, note: "not_loading" };
      if (clickCalls === 2) return { ok: false, stillLoading: true, note: "still_loading" };
      return origClick();
    };
    const cycle = new GenerationCycle({
      dataDir: dir,
      world,
      review: async () => undefined,
      now: () => clock,
      clickAttempts: 5,
      clickRetryMs: 0,
    });
    cycle.observe(observation({ at: clock }));
    clock = 30_000;
    await cycle.tick();
    expect(clickCalls).toBe(3);
    expect(cycle.generation).toBe(2);
  });

  test("respawn calls skipTos when health reports TermsOfServiceState and waits for MainScreenState", async () => {
    const dir = dataDir();
    let clock = 0;
    const world = new FakeWorld();
    let tosSkipped = 0;
    let gameState = "IngameState";
    world.safeLogout = async () => {
      world.logouts += 1;
      world.inGame = false;
      gameState = "TermsOfServiceState";
      return { ok: true, finalState: "TermsOfServiceState" };
    };
    world.health = async () => ({
      ok: true,
      inGame: world.inGame,
      gameState,
      playerDead: false,
      zombieKills: 0,
    });
    world.skipTos = async () => {
      tosSkipped += 1;
      gameState = "MainScreenState";
      return { ok: true, note: "skipped" };
    };
    world.clickToStart = async () => {
      world.clicks += 1;
      world.inGame = true;
      gameState = "IngameState";
      return { ok: true };
    };
    const logs: string[] = [];
    const cycle = new GenerationCycle({
      dataDir: dir,
      world,
      review: async () => undefined,
      now: () => clock,
      log: (event) => logs.push(event),
      clickAttempts: 5,
      clickRetryMs: 0,
    });
    cycle.observe(observation({ at: clock }));
    clock = 30_000;
    await cycle.tick();
    expect(tosSkipped).toBe(1);
    expect(logs).toContain("generation_respawn_skip_tos");
    expect(world.created).toEqual(["myelin-pz-gen-2"]);
    expect(cycle.generation).toBe(2);
  });

  test("respawn skips safeLogout and newSingleplayer when entry health reports GameLoadingState", async () => {
    const dir = dataDir();
    let clock = 0;
    const world = new FakeWorld();
    world.inGame = false;
    let gameState = "GameLoadingState";
    world.health = async () => ({
      ok: true,
      inGame: world.inGame,
      gameState,
      playerDead: false,
      zombieKills: 0,
    });
    world.clickToStart = async () => {
      world.clicks += 1;
      world.inGame = true;
      gameState = "IngameState";
      return { ok: true };
    };
    const cycle = new GenerationCycle({
      dataDir: dir,
      world,
      review: async () => undefined,
      now: () => clock,
      clickAttempts: 5,
      clickRetryMs: 0,
    });
    cycle.observe(observation({ at: clock }));
    // Clear preLogout so respawn relies on its entry health() check.
    clock = 30_000;
    await cycle.tick();
    expect(world.logouts).toBe(1); // only preLogout from beginDeath; respawn itself skipped safeLogout
    expect(world.created).toEqual([]);
    expect(world.clicks).toBe(1);
    expect(cycle.generation).toBe(2);
  });

  test("respawn retries clickToStart when the first two calls throw timeout errors", async () => {
    const dir = dataDir();
    let clock = 0;
    const world = new FakeWorld();
    let clickCalls = 0;
    const origClick = world.clickToStart.bind(world);
    world.clickToStart = async () => {
      clickCalls += 1;
      if (clickCalls <= 2) throw new Error("POST /debug/click_to_start timed out after 15000 ms");
      return origClick();
    };
    const logs: string[] = [];
    const cycle = new GenerationCycle({
      dataDir: dir,
      world,
      review: async () => undefined,
      now: () => clock,
      log: (event) => logs.push(event),
      clickAttempts: 5,
      clickRetryMs: 0,
    });
    cycle.observe(observation({ at: clock }));
    clock = 30_000;
    await cycle.tick();
    expect(clickCalls).toBe(3);
    expect(logs.filter((event) => event === "generation_respawn_click_retry")).toHaveLength(2);
    expect(cycle.generation).toBe(2);
  });
});
