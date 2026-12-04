import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EnvironmentAdapter, RawSnapshot, SyscallResult } from "../src/core/adapter";
import { Brain, type BrainEvent, type ChatMessage } from "../src/core/brain";
import { BRAIN_TOOLS } from "../src/core/brain-tools";
import { MindRepo } from "../src/core/mind-repo";
import { RuntimeLoop, type RuntimeEvent } from "../src/core/runtime-loop";
import { PzAdapter, type FetchLike } from "../src/adapters/pz/pz-adapter";
import { ActivityTracker } from "../src/stream/activity-tracker";
import { GenerationCycle, GenerationLedger, type WorldHealth, type WorldPort } from "../src/stream/generation-cycle";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

const SEED = join(import.meta.dir, "fixtures", "mind-seed");

function createSeedMind(dir: string, guardCode: string): MindRepo {
  cpSync(SEED, dir, { recursive: true });
  writeFileSync(
    join(dir, "perception", "view.js"),
    `export function project(raw) {
  const s = raw.state || {};
  return { summaryText: "pos=(" + (s.x || 0) + "," + (s.y || 0) + ")", signals: { vitals: { health: s.bodyHealth || 100 }, threat: s.threat || 0 } };
}\n`,
    "utf8",
  );
  writeFileSync(join(dir, "reflex", "guard.js"), `${guardCode}\n`, "utf8");
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["add", "--all"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "seed"], { cwd: dir, stdio: "ignore" });
  const repo = new MindRepo({ dir, autoPush: false });
  repo.open();
  return repo;
}

class ControlledAdapter implements EnvironmentAdapter {
  readonly name = "stub-pz";
  readonly manual = "stub manual";
  readonly syscalls = [
    { name: "nav_goto", description: "walk to", paramsSchema: { type: "object" }, longRunning: true },
    { name: "combat_stance", description: "combat", paramsSchema: { type: "object" }, longRunning: true },
    { name: "door_toggle", description: "door", paramsSchema: { type: "object" } },
  ];

  rawCalls = 0;
  state: Record<string, unknown> = { x: 100, y: 200, bodyHealth: 100, threat: 0, playerDead: false };
  pendingResolves: Array<(res: SyscallResult) => void> = [];

  async raw(): Promise<RawSnapshot> {
    this.rawCalls += 1;
    return { t: Date.now(), seq: this.rawCalls, data: { state: { ...this.state } } };
  }

  async invoke(name: string, _params: Record<string, unknown>, signal: AbortSignal): Promise<SyscallResult> {
    if (name === "door_toggle" || name === "bandage") return { ok: true };
    return new Promise<SyscallResult>((resolve) => {
      const onAbort = () => resolve({ ok: false, error: "aborted" });
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      this.pendingResolves.push((res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      });
    });
  }
}

function makeFakeBrain(wakes: string[]): Brain {
  return {
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 },
    contextMetrics: null,
    note: { read: () => ({ revision: 0, content: "" }) },
    subscribe: () => () => undefined,
    takeQuestion: () => "",
    resetHistory: () => undefined,
    abortCurrent: () => undefined,
    runOnce: async ({ trigger }: { trigger: string }) => {
      wakes.push(trigger);
      return { text: "ok", toolCalls: 0, aborted: false, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 } };
    },
    directive: async (text: string) => {
      wakes.push(text);
      return { text: "ok", toolCalls: 0, aborted: false, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 } };
    },
  } as unknown as Brain;
}

describe("RuntimeLoop anti-preemption & guard transparency", () => {
  test("maybeWakeL2 skips heartbeat while inFlight < 60s and wakes once inFlight >= 60s", async () => {
    const dir = tempDir("myelin-inflight-");
    try {
      const mind = createSeedMind(dir, "export function step() { return { interrupt: false }; }");
      const adapter = new ControlledAdapter();
      let now = 1_000_000;
      const wakes: string[] = [];
      const loop = new RuntimeLoop({
        adapter,
        mind,
        repoDisplay: "local/test",
        brainIntervalMs: 20_000,
        clock: () => now,
      });
      loop.attachBrain(makeFakeBrain(wakes));

      await loop.startSyscall("nav_goto", { x: 150, y: 250 });
      await loop.tick();

      // Advance 25s (> 20s heartbeat, < 60s inFlight guard): must NOT wake L2
      now += 25_000;
      await loop.tick();
      await loop.whenBrainIdle();
      expect(wakes).toHaveLength(0);

      // Advance another 40s (total 65s >= 60s): fallback wake MUST trigger
      now += 40_000;
      await loop.tick();
      await loop.whenBrainIdle();
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("有一会儿没做事了");

      loop.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("guard preempting inFlight records origin/dest coords and reason in wake context and flightRecorder", async () => {
    const dir = tempDir("myelin-guard-coords-");
    try {
      const mind = createSeedMind(
        dir,
        `export function step(view) {
  if ((view.signals && view.signals.threat) > 0) {
    return { interrupt: true, reason: "近身僵尸", action: { name: "nav_goto", params: { x: 88, y: 188 } } };
  }
  return { interrupt: false };
}`,
      );
      const adapter = new ControlledAdapter();
      adapter.state = { x: 100, y: 200, bodyHealth: 100, threat: 0, playerDead: false };
      let now = 10_000;
      const wakes: string[] = [];
      const loop = new RuntimeLoop({
        adapter,
        mind,
        repoDisplay: "local/test",
        brainIntervalMs: 0,
        clock: () => now,
      });
      loop.attachBrain(makeFakeBrain(wakes));

      await loop.startSyscall("nav_goto", { x: 300, y: 400 });
      await loop.tick();
      expect(wakes).toHaveLength(0);

      // Inject zombie threat
      now += 500;
      adapter.state = { x: 102.5, y: 204, bodyHealth: 100, threat: 1, playerDead: false };
      await loop.tick();
      await loop.whenBrainIdle();

      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("[guard 贴脸撤离]");
      expect(wakes[0]).toContain("近身僵尸");
      expect(wakes[0]).toContain("(102.5,204)");
      expect(wakes[0]).toContain("(88,188)");
      expect(wakes[0]).toContain("非上一次导航漂移");

      const trace = loop.flightTrace(30_000);
      expect(trace).toContain("[guard 贴脸撤离]");
      expect(trace).toContain("(102.5,204)");

      // Complete the guard retreat and verify completion flight trace also logs end coords
      now += 1000;
      adapter.state = { x: 88, y: 188, bodyHealth: 100, threat: 0, playerDead: false };
      adapter.pendingResolves[1]?.({ ok: true });
      await new Promise((r) => setTimeout(r, 10));
      await loop.tick();
      const traceAfter = loop.flightTrace(30_000);
      expect(traceAfter).toContain("从 (102.5,204) 撤离至 (88,188)");

      loop.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("4Hz tick pauses adapter.raw() while generation is dead or respawning", async () => {
    const dir = tempDir("myelin-dead-pause-");
    const dataDir = tempDir("myelin-dead-data-");
    try {
      const mind = createSeedMind(dir, "export function step() { return { interrupt: false }; }");
      const adapter = new ControlledAdapter();
      let now = 5_000;
      const world: WorldPort = {
        health: async () => ({ ok: true, inGame: true, gameState: "IngameState", playerDead: false, zombieKills: 0 }),
        safeLogout: async () => ({ ok: true, finalState: "MainMenu" }),
        newSingleplayer: async () => ({ ok: true }),
        clickToStart: async () => ({ ok: true }),
      };
      const cycle = new GenerationCycle({
        dataDir,
        world,
        review: async () => undefined,
        now: () => now,
      });
      const loop = new RuntimeLoop({
        adapter,
        mind,
        repoDisplay: "local/test",
        generation: cycle,
        brainIntervalMs: 0,
        clock: () => now,
      });

      await loop.tick();
      expect(adapter.rawCalls).toBe(1);

      // Character dies on tick 2
      adapter.state = { ...adapter.state, playerDead: true };
      await loop.tick();
      expect(adapter.rawCalls).toBe(2);
      expect(cycle.dead).toBe(true);

      // Subsequent ticks while dead must NOT poll adapter.raw()
      await loop.tick();
      await loop.tick();
      await loop.tick();
      expect(adapter.rawCalls).toBe(2);

      loop.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("resetForNewGeneration clears stale view/lastRaw and refreshes a fresh frame before waking L2", async () => {
    const dir = tempDir("myelin-reset-gen-");
    try {
      const mind = createSeedMind(dir, "export function step() { return { interrupt: false }; }");
      const adapter = new ControlledAdapter();
      adapter.state = { x: 111, y: 222, bodyHealth: 0, threat: 5, playerDead: true };

      const situations: Array<{ trigger: string; situation: string }> = [];
      const loop = new RuntimeLoop({
        adapter,
        mind,
        repoDisplay: "local/test",
        brainIntervalMs: 0,
      });
      loop.attachBrain({
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 },
        contextMetrics: null,
        note: { read: () => ({ revision: 0, content: "" }) },
        subscribe: () => () => undefined,
        takeQuestion: () => "",
        resetHistory: () => undefined,
        abortCurrent: () => undefined,
        runOnce: async ({ trigger, situation }: { trigger: string; situation: string }) => {
          situations.push({ trigger, situation });
          return { text: "ok", toolCalls: 0, aborted: false, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 } };
        },
        directive: async () => ({ text: "ok", toolCalls: 0, aborted: false, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 } }),
      } as unknown as Brain);

      // Tick once on the old generation so lastRaw/view hold the corpse snapshot
      await loop.tick();
      expect(loop.getState().summaryText).toBe("pos=(111,222)");

      // New generation spawns at new coordinates with full health
      adapter.state = { x: 555, y: 666, bodyHealth: 100, threat: 0, playerDead: false };
      await loop.resetForNewGeneration();

      expect(situations).toHaveLength(1);
      expect(situations[0]!.situation).toContain("pos=(555,666)");
      expect(situations[0]!.situation).not.toContain("pos=(111,222)");
      expect(loop.getState().summaryText).toBe("pos=(555,666)");
      expect(loop.getState().vitals).toEqual({ health: 100 });

      // If adapter.raw() fails on reset, stale view/lastRaw must NOT remain
      adapter.raw = async () => {
        throw new Error("bridge offline");
      };
      await loop.resetForNewGeneration();
      expect(loop.latest).toBeNull();
      expect(loop.getState().summaryText).toBe("");
      expect(loop.getState().vitals).toEqual({});
      expect(situations).toHaveLength(2);
      expect(situations[1]!.situation).toContain("还没有读到现场");

      loop.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("guardWhileBodyBusy emits reflex event and uses emergency bandage wording for bandage", async () => {
    const dir = tempDir("myelin-guard-bandage-");
    try {
      const mind = createSeedMind(
        dir,
        `export function step(view) {
  if ((view.signals && view.signals.threat) > 0) {
    return { interrupt: true, reason: "emergency_bleed_bandage", action: { name: "bandage", params: { part: "Forearm_L" } } };
  }
  return { interrupt: false };
}`,
      );
      const adapter = new ControlledAdapter();
      adapter.state = { x: 50, y: 60, bodyHealth: 40, threat: 0, playerDead: false };
      const wakes: string[] = [];
      const reflexEvents: Array<Extract<RuntimeEvent, { type: "reflex" }>> = [];
      const loop = new RuntimeLoop({
        adapter,
        mind,
        repoDisplay: "local/test",
        brainIntervalMs: 0,
        onEvent: (event) => {
          if (event.type === "reflex") reflexEvents.push(event);
        },
      });
      loop.attachBrain(makeFakeBrain(wakes));

      await loop.startSyscall("nav_goto", { x: 300, y: 400 });
      await loop.tick();
      expect(reflexEvents).toHaveLength(0);

      // Trigger emergency bleed bandage while body is busy
      adapter.state = { x: 50, y: 60, bodyHealth: 35, threat: 1, playerDead: false };
      await loop.tick();
      await loop.whenBrainIdle();

      expect(reflexEvents).toHaveLength(1);
      expect(reflexEvents[0]).toEqual({
        type: "reflex",
        slot: "guard",
        reason: "emergency_bleed_bandage",
        action: 'bandage {"part":"Forearm_L"}',
        interrupted: "nav_goto",
        origin: { x: 50, y: 60 },
      });

      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("[guard 紧急止血]");
      expect(wakes[0]).not.toContain("[guard 贴脸撤离]");

      const trace = loop.flightTrace(30_000);
      expect(trace).toContain("[guard 紧急止血]");
      expect(trace).not.toContain("[guard 贴脸撤离]");

      loop.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stale_turn_vs_active_guard rejects stale L2 nav_head/travel when 4Hz reflex preempted mid-turn, and allows takeover in a new turn", async () => {
    const dir = tempDir("myelin-stale-guard-");
    try {
      const mind = createSeedMind(
        dir,
        `export function step(view) {
  if (view.signals.threat >= 1) {
    return { interrupt: true, reason: "point_blank_escape", action: { name: "combat_stance", params: { stance: "peel_retreat", params: { dir: "N" } } } };
  }
  return { interrupt: false };
}`,
      );
      writeFileSync(
        join(dir, "skills", "travel.js"),
        `export const SKILL_META = { description: "travel" };\nexport function* run() { yield { syscall: "nav_head", params: { dir: "S", dist: 10 } }; }\n`,
        "utf8",
      );
      execFileSync("git", ["add", "--all"], { cwd: dir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "add travel skill"], { cwd: dir, stdio: "ignore" });
      mind.open();

      const adapter = new ControlledAdapter();
      (adapter.syscalls as Array<{ name: string; description: string; paramsSchema: Record<string, unknown>; longRunning?: boolean }>).push({
        name: "nav_head",
        description: "head",
        paramsSchema: { type: "object" },
        longRunning: true,
      });

      let now = 1_000_000;
      let abortedCount = 0;
      const origInvoke = adapter.invoke.bind(adapter);
      adapter.invoke = async (name, params, signal) => {
        signal.addEventListener("abort", () => {
          abortedCount += 1;
        }, { once: true });
        return origInvoke(name, params, signal);
      };

      const loop = new RuntimeLoop({
        adapter,
        mind,
        repoDisplay: "local/test",
        brainIntervalMs: 0,
        clock: () => now,
      });

      let turnPhase = 1;
      let turn1CallRes: unknown = null;
      let turn1SkillRes: unknown = null;
      let turn2CallRes: unknown = null;

      const brain = {
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 },
        contextMetrics: null,
        note: { read: () => ({ revision: 0, content: "" }) },
        subscribe: () => () => undefined,
        takeQuestion: () => "",
        resetHistory: () => undefined,
        abortCurrent: () => undefined,
        runOnce: async () => {
          if (turnPhase === 1) {
            // While L2 turn 1 is thinking, advance clock and trigger 4Hz reflex guard
            now += 100;
            adapter.state = { x: 100, y: 200, bodyHealth: 100, threat: 2, playerDead: false };
            await loop.tick();
            // Now L2 emits stale nav_head / travel from before the reflex started
            turn1CallRes = await loop.startSyscall("nav_head", { dir: "S", dist: 10 });
            turn1SkillRes = loop.startSkill("travel", {});
          } else {
            // New turn starts AFTER reflex started: allowed to take over
            turn2CallRes = await loop.startSyscall("nav_head", { dir: "E", dist: 5 });
          }
          return { text: "ok", toolCalls: 0, aborted: false, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 } };
        },
        directive: async () => ({ text: "ok", toolCalls: 0, aborted: false, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 } }),
      } as unknown as Brain;

      loop.attachBrain(brain);
      await loop.runTurn("turn 1");

      expect(turn1CallRes).toMatchObject({
        ok: false,
        error: "stale_turn_vs_active_guard",
        activeGuard: "point_blank_escape",
        activeAction: "combat_stance",
      });
      expect(turn1SkillRes).toMatchObject({
        ok: false,
        error: "stale_turn_vs_active_guard",
        activeGuard: "point_blank_escape",
        activeAction: "combat_stance",
      });
      // Active reflex must NOT have been aborted
      expect(abortedCount).toBe(0);

      // Start turn 2 at a later timestamp: takeover is permitted
      turnPhase = 2;
      now += 500;
      await loop.runTurn("turn 2");

      expect(turn2CallRes).toMatchObject({
        status: "started",
        syscall: { name: "nav_head", params: { dir: "E", dist: 5 } },
      });
      expect((turn2CallRes as { hint?: string }).hint).toContain("End this turn with plain text only; do NOT call set_focus or inspect_raw.");
      expect(abortedCount).toBe(1);

      // Verify startSkill also returns hint when permitted, and inspect_raw forbids inlined fields
      const skillRes = loop.startSkill("travel", {});
      expect(skillRes).toMatchObject({ ok: true, status: "started", skill: "travel" });
      expect((skillRes as { hint?: string }).hint).toContain("End this turn with plain text only; do NOT call set_focus or inspect_raw.");
      const inspectTool = BRAIN_TOOLS.find((t) => t.name === "inspect_raw");
      expect(inspectTool?.description).toContain("containers.containers[0]");
      expect(inspectTool?.description).toContain("inventory.items");
      expect(inspectTool?.description).toContain("state.nearestZombies");

      loop.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("PzAdapter.safeLogout transient timeout tolerance", () => {
  test("tolerates transient /health errors inside polling loop and succeeds when MainMenu arrives", async () => {
    let healthCalls = 0;
    const fetchImpl: FetchLike = async (url) => {
      const path = new URL(url).pathname;
      if (path === "/action/safe_logout") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (path === "/health") {
        healthCalls += 1;
        if (healthCalls === 1) {
          throw new Error("request timed out");
        }
        if (healthCalls === 2) {
          return new Response(JSON.stringify({ ok: true, inGame: true, gameState: "IngameState", playerDead: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, inGame: false, gameState: "MainMenu", playerDead: false }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const adapter = new PzAdapter({ fetchImpl });
    const res = await adapter.safeLogout("test", 10_000);
    expect(res).toEqual({ ok: true, finalState: "MainMenu" });
    expect(healthCalls).toBe(3);
  });
});

describe("ActivityTracker & generation persistence", () => {
  test("computes distance, buildings, weight, weapons, ratios, tool counts, and day_milestone", () => {
    const milestones: Array<{ generation: number; day: number; zombieKills: number }> = [];
    const tracker = new ActivityTracker({
      onDayMilestone: (m) => milestones.push({ generation: m.generation, day: m.day, zombieKills: m.zombieKills }),
    });

    // Tick 1: spawn at (100, 100), indoor building 10, day 1
    tracker.recordTick({
      state: { x: 100, y: 100, buildingId: 10, inventoryWeight: 4.5, isAsleep: false, isOutside: false, gameDay: 1, zombieKills: 0 },
      control: { intent: null },
    }, 3);

    // Tick 2: walk 3 tiles (to 103, 100), outdoor, equipped BaseballBat
    tracker.recordTick({
      state: {
        x: 103,
        y: 100,
        buildingId: 0,
        inventoryWeight: 7.2,
        equippedWeapon: { name: "BaseballBat", condition: 10, conditionMax: 15 },
        isAsleep: false,
        isOutside: true,
        gameDay: 1,
        zombieKills: 2,
      },
      control: { intent: { kind: "navigate" } },
    }, 3);

    // Tick 3: teleport > 20 tiles (to 200, 200) -> distanceWalked ignores jump, maxHomeDist updates
    tracker.recordTick({
      state: { x: 200, y: 200, buildingDefId: 20, inventoryWeight: 6.0, isAsleep: true, isOutside: false, gameDay: 1, zombieKills: 2 },
      control: {},
    }, 3);

    // Tick 4: idle (same coords, awake, not in combat), crosses to day 2
    tracker.recordTick({
      state: { x: 200, y: 200, buildingDefId: null, inventoryWeight: 5.0, isAsleep: false, isOutside: false, gameDay: 2, zombieKills: 5 },
      control: {},
    }, 3);

    tracker.recordToolCall("run_skill");
    tracker.recordToolCall("run_skill");
    tracker.recordToolCall("call_syscall");
    tracker.recordToolCall("inspect_raw");

    const summary = tracker.summary();
    expect(summary.distanceWalked).toBe(3);
    expect(summary.maxHomeDist).toBe(141.42);
    expect(summary.buildingsVisited).toBe(2); // 10 and 20, null/0 excluded
    expect(summary.peakInventoryWeight).toBe(7.2);
    expect(summary.weaponsEquippedCount).toBe(1);
    expect(summary.totalTicks).toBe(4);
    expect(summary.sleepTicks).toBe(1);
    expect(summary.outdoorTicks).toBe(1);
    expect(summary.idleTicks).toBe(2); // tick 1 (stepDist=0, awake, not combat) and tick 4
    expect(summary.sleepRatio).toBe(0.25);
    expect(summary.outdoorRatio).toBe(0.25);
    expect(summary.idleRatio).toBe(0.5);
    expect(summary.l1SkillCalls).toBe(2);
    expect(summary.rawSyscallCalls).toBe(1);
    expect(summary.inspectRawCalls).toBe(1);

    expect(milestones).toEqual([{ generation: 3, day: 2, zombieKills: 5 }]);

    tracker.reset();
    expect(tracker.summary().totalTicks).toBe(0);
    expect(tracker.summary().buildingsVisited).toBe(0);
  });

  test("ActivityTracker excludes currentActions and navigate intent from idleTicks, counting only true idle", () => {
    const tracker = new ActivityTracker();

    // Tick 1: stationary, no timed action, no navigate intent -> true idle (1)
    tracker.recordTick({
      state: { x: 100, y: 100, isAsleep: false, currentActions: [] },
      control: { intent: null },
    });

    // Tick 2: stationary, but performing a timed action (looting/bandaging) -> NOT idle
    tracker.recordTick({
      state: { x: 100, y: 100, isAsleep: false, currentActions: [{ name: "ISApplyBandage" }] },
      control: { intent: null },
    });

    // Tick 3: stationary (navigating startup), intent.kind === "navigate" -> NOT idle
    tracker.recordTick({
      state: { x: 100, y: 100, isAsleep: false, currentActions: [] },
      control: { intent: { kind: "navigate" } },
    });

    // Tick 4: stationary, empty currentActions, non-navigate idle intent -> true idle (2)
    tracker.recordTick({
      state: { x: 100, y: 100, isAsleep: false, currentActions: [] },
      control: { intent: { kind: "idle" } },
    });

    const summary = tracker.summary();
    expect(summary.totalTicks).toBe(4);
    expect(summary.idleTicks).toBe(2);
    expect(summary.idleRatio).toBe(0.5);
  });

  test("persists activity in generations.json, remains compatible with legacy runs without activity, and injects into reviewGeneration", async () => {
    const dataDir = tempDir("myelin-gen-activity-");
    const mindDir = tempDir("myelin-mind-activity-");
    try {
      // Seed legacy generations.json without activity field
      const ledgerFile = join(dataDir, "generations.json");
      writeFileSync(
        ledgerFile,
        JSON.stringify({
          version: 1,
          generation: 2,
          runs: [
            {
              generation: 1,
              saveName: "myelin-pz-gen-1",
              startedAt: 1000,
              endedAt: 2000,
              aliveMs: 1000,
              gameDays: 1,
              zombieKills: 0,
              cause: "伤势过重",
            },
          ],
          lastDeath: null,
        }),
        "utf8",
      );

      const tracker = new ActivityTracker();
      tracker.recordTick({ state: { x: 10, y: 10, buildingId: 5, inventoryWeight: 3.1, gameDay: 1 } }, 2);
      tracker.recordTick({ state: { x: 15, y: 10, buildingId: 5, inventoryWeight: 3.1, gameDay: 1 } }, 2);
      tracker.recordToolCall("run_skill");

      const mind = createSeedMind(mindDir, "export function step() { return { interrupt: false }; }");
      const adapter = new ControlledAdapter();
      const wakes: string[] = [];
      const loop = new RuntimeLoop({ adapter, mind, repoDisplay: "local/test", activity: tracker });
      loop.attachBrain(makeFakeBrain(wakes));

      const world: WorldPort = {
        health: async () => ({ ok: true, inGame: true, gameState: "IngameState", playerDead: false, zombieKills: 0 }),
        safeLogout: async () => ({ ok: true, finalState: "MainMenu" }),
        newSingleplayer: async () => ({ ok: true }),
        clickToStart: async () => ({ ok: true }),
      };

      const cycle = new GenerationCycle({
        dataDir,
        world,
        activitySummary: () => tracker.summary(),
        review: async (packet) => {
          await loop.reviewGeneration(packet);
        },
      });

      expect(cycle.ledger.runs).toHaveLength(1);
      expect(cycle.ledger.runs[0]!.activity).toBeUndefined();

      cycle.beginDeath({
        at: 5000,
        playerDead: true,
        name: "Myelin",
        gameDay: 1,
        gameTime: "12:00",
        zombieKills: 4,
        summary: "ok",
        vitals: {},
        deathCause: "被咬伤（感染）",
      });

      await new Promise((r) => setTimeout(r, 30));

      const saved = JSON.parse(readFileSync(ledgerFile, "utf8")) as { runs: Array<{ generation: number; activity?: { distanceWalked: number } }> };
      expect(saved.runs).toHaveLength(2);
      expect(saved.runs[0]!.activity).toBeUndefined();
      expect(saved.runs[1]!.activity?.distanceWalked).toBe(5);

      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("本代活跃度指标摘要");
      expect(wakes[0]).toContain("不要在安全屋苟着刷天数，白天主动探索搜刮与清怪，优先调用 L1 技能");

      loop.stop();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(mindDir, { recursive: true, force: true });
    }
  });
});

describe("Brain l2_tool summaries", () => {
  test("tool BrainEvent includes argsSummary and resultSummary truncated to <= 200 chars", async () => {
    const longValue = "x".repeat(350);
    let callNum = 0;
    const fetchImpl = async () => {
      callNum += 1;
      if (callNum === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: { name: "write_note", arguments: JSON.stringify({ content: longValue }) },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const brain = new Brain({
      llm: { baseUrl: "http://stub.local/v1", model: "stub-model" },
      manual: "manual",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      tools: {
        adapter: new ControlledAdapter(),
        mind: {
          listFiles: () => [],
          inspectPath: () => ({ path: "", code: "", manifest: null }),
          proposeChange: () => ({ sha: "0".repeat(40), shortSha: "0000000", message: "", files: [], kind: "update" }),
          revertFile: () => ({ sha: "0".repeat(40), shortSha: "0000000", message: "", files: [], kind: "revert" }),
        } as unknown as MindRepo,
        latestRaw: () => ({ t: 1, seq: 1, data: { state: {} } }),
        runSkill: async () => ({ ok: true }),
      },
    });

    const toolEvents: Array<Extract<BrainEvent, { type: "tool" }>> = [];
    brain.subscribe((event) => {
      if (event.type === "tool") toolEvents.push(event);
    });

    await brain.runOnce({ trigger: "test", situation: "ok" });
    expect(toolEvents).toHaveLength(1);
    expect(toolEvents[0]!.name).toBe("write_note");
    expect(toolEvents[0]!.ok).toBe(true);
    expect(toolEvents[0]!.argsSummary!.length).toBeLessThanOrEqual(200);
    expect(toolEvents[0]!.argsSummary!.length).toBeGreaterThan(0);
    expect(toolEvents[0]!.resultSummary!.length).toBeLessThanOrEqual(200);
    expect(toolEvents[0]!.resultSummary!.length).toBeGreaterThan(0);
  });

  test("runReflexChain does not emit duplicate reflex events when dispatch is skipped by actionInertiaMs", async () => {
    const dir = tempDir("myelin-reflex-inertia-");
    try {
      const mind = createSeedMind(
        dir,
        `export function step() {
  return { interrupt: false, reason: "danger", action: { name: "door_toggle", params: { objectKey: "d1" } } };
}`,
      );
      const adapter = new ControlledAdapter();
      let now = 10_000;
      const reflexEvents: Array<Extract<RuntimeEvent, { type: "reflex" }>> = [];
      const loop = new RuntimeLoop({
        adapter,
        mind,
        repoDisplay: "local/test",
        brainIntervalMs: 0,
        actionInertiaMs: 2_000,
        clock: () => now,
        onEvent: (event) => {
          if (event.type === "reflex") reflexEvents.push(event);
        },
      });

      await loop.tick();
      expect(reflexEvents).toHaveLength(1);

      // Within actionInertiaMs (500ms < 2000ms): dispatch is skipped, so no second reflex event
      now += 500;
      await loop.tick();
      expect(reflexEvents).toHaveLength(1);

      // Past actionInertiaMs (2500ms >= 2000ms): dispatched again, emits second reflex event
      now += 2_000;
      await loop.tick();
      expect(reflexEvents).toHaveLength(2);

      loop.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("maybeWakeL2 skips normal heartbeat wake when currentActions contains ISApplyBandage", async () => {
    const dir = tempDir("myelin-bandage-wake-");
    try {
      const mind = createSeedMind(dir, "export function step() { return { interrupt: false }; }");
      const adapter = new ControlledAdapter();
      adapter.state = {
        x: 100,
        y: 200,
        bodyHealth: 80,
        threat: 0,
        playerDead: false,
        currentActions: [{ position: 1, type: "ISApplyBandage", started: true, progress: 0.4 }],
      };
      let now = 100_000;
      const wakes: string[] = [];
      const loop = new RuntimeLoop({
        adapter,
        mind,
        repoDisplay: "local/test",
        brainIntervalMs: 20_000,
        clock: () => now,
      });
      loop.attachBrain(makeFakeBrain(wakes));

      await loop.tick();
      now += 25_000;
      await loop.tick();
      await loop.whenBrainIdle();
      expect(wakes).toHaveLength(0);

      // Once bandaging finishes, heartbeat wake resumes
      adapter.state = {
        x: 100,
        y: 200,
        bodyHealth: 80,
        threat: 0,
        playerDead: false,
        currentActions: [],
      };
      await loop.tick();
      await loop.whenBrainIdle();
      expect(wakes).toHaveLength(1);

      loop.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
