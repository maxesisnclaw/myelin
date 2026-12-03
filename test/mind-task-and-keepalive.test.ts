/**
 * Phase 4: the background coding engine, the adapter's own keepalive, and the one concurrency rule that
 * matters — a syscall that takes seconds must never hold the 4 Hz guard still.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { PzAdapter, type FetchLike } from "../src/adapters/pz/pz-adapter";
import type { EnvironmentAdapter, RawSnapshot, SyscallResult, SyscallSpec } from "../src/core/adapter";
import { Brain, type ChatMessage } from "../src/core/brain";
import { describeMindTaskResult, MindTaskRunner } from "../src/core/mind-task";
import { MindRepo } from "../src/core/mind-repo";
import { RuntimeLoop, type RuntimeEvent } from "../src/core/runtime-loop";

const REPO = "github.com/maxesisnclaw/myelin-pz-mind";

// ---------------------------------------------------------------------------------------------------------------
// the seed soft layer: a view with a threat number, a guard that acts on it, one long skill
// ---------------------------------------------------------------------------------------------------------------

const VIEW = `export function project(raw) {
  const data = raw || {};
  const state = data.state || {};
  const zombies = Array.isArray(state.nearestZombies) ? state.nearestZombies : [];
  let nearest = null;
  for (const zombie of zombies) {
    const distance = Number(zombie.distance);
    if (!Number.isFinite(distance)) continue;
    if (nearest === null || distance < nearest) nearest = distance;
  }
  return {
    summaryText: String(state.name || "我") + " 最近威胁 " + String(nearest),
    signals: { threat: { nearest: nearest }, vitals: { health: Number(state.bodyHealth) || 0 } }
  };
}
`;

const GUARD = `export function step(view, raw, mem) {
  const threat = (view && view.signals && view.signals.threat) || {};
  const nearest = typeof threat.nearest === "number" ? threat.nearest : 999;
  if (nearest < 1.2) {
    return { interrupt: true, reason: "有东西贴到脸上了", action: { name: "nav_head", params: { dir: "北", dist: 6 } } };
  }
  return { interrupt: false, reason: "", action: null };
}
`;

const WALK_LONG = `export const SKILL_META = { name: "walk_long", description: "走一段远路", params: {} };

export function* run(params, ctx) {
  yield ctx.emit("出发去北边", "act");
  const moved = yield ctx.call("nav_head", { dir: "北", dist: 20 });
  return ctx.done("走完了：" + String(moved && moved.ok));
}
`;

const DRINK_SKILL = `export const SKILL_META = { name: "drink_water", description: "找到水就喝一口", params: {} };

export function* run(params, ctx) {
  yield ctx.emit("喝口水", "act");
  return ctx.done("喝完了");
}
`;

const SEED = [
  { path: "perception/view.js", code: VIEW },
  { path: "reflex/guard.js", code: GUARD },
  { path: "skills/walk_long.js", code: WALK_LONG },
];

// ---------------------------------------------------------------------------------------------------------------
// a throwaway mind repository
// ---------------------------------------------------------------------------------------------------------------

interface World {
  root: string;
  bare: string;
  work: string;
}

const worlds: World[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function createWorld(): World {
  const root = mkdtempSync(join(tmpdir(), "myelin-p4-"));
  const bare = join(root, "mind.git");
  const work = join(root, "mind");
  execFileSync("git", ["init", "--bare", "-b", "main", bare], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  execFileSync("git", ["clone", bare, work], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(work, ["config", "core.autocrlf", "false"]);
  git(work, ["config", "user.name", "myelin-mind"]);
  git(work, ["config", "user.email", "claw@maxng.cc"]);
  for (const file of SEED) {
    const target = join(work, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.code, "utf8");
  }
  git(work, ["add", "--all"]);
  git(work, ["-c", "commit.gpgsign=false", "commit", "-m", "初始种子"]);
  git(work, ["push", "origin", "main"]);
  return { root, bare, work };
}

afterEach(() => {
  while (worlds.length > 0) {
    const world = worlds.pop();
    if (world === undefined) continue;
    try {
      rmSync(world.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch (error) {
      // a git child may still hold the directory for a moment; the temp dir is not worth failing a test over
    }
  }
});

async function waitForBareCommit(world: World, sha: string): Promise<string> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const pushed = git(world.work, ["--git-dir", world.bare, "rev-parse", "refs/heads/main"]).trim();
    if (pushed === sha) return pushed;
    await Bun.sleep(50);
  }
  return git(world.work, ["--git-dir", world.bare, "rev-parse", "refs/heads/main"]).trim();
}

// ---------------------------------------------------------------------------------------------------------------
// mock worlds and scripted models
// ---------------------------------------------------------------------------------------------------------------

class BasicAdapter implements EnvironmentAdapter {
  readonly name = "mock-world";
  readonly manual = "《测试世界原语手册》：raw().data.state 是角色本体，nearestZombies 是附近的威胁。";
  readonly syscalls: readonly SyscallSpec[] = [{ name: "bandage", description: "bandage", paramsSchema: { type: "object" } }];
  private seq = 0;

  async raw(): Promise<RawSnapshot> {
    this.seq += 1;
    return { t: Date.now(), seq: this.seq, data: { state: { name: "Tester", bodyHealth: 86, nearestZombies: [] }, control: {} } };
  }

  async invoke(): Promise<SyscallResult> {
    return { ok: true, data: {} };
  }
}

interface SlowState {
  name: string;
  bodyHealth: number;
  nearestZombies: unknown[];
}

/** A world whose `nav_head` only ends after 5 s or when the runtime aborts it. */
class SlowAdapter implements EnvironmentAdapter {
  readonly name = "slow-world";
  readonly manual = "《测试世界原语手册》：nav_head 是持续走路的原子原语。";
  readonly syscalls: readonly SyscallSpec[] = [
    { name: "nav_head", description: "walk", paramsSchema: { type: "object" }, longRunning: true },
  ];
  readonly data: { state: SlowState } = { state: { name: "Tester", bodyHealth: 90, nearestZombies: [] } };
  rawCalls = 0;
  started = 0;
  aborted = 0;
  releaseReasons: string[] = [];

  async raw(): Promise<RawSnapshot> {
    this.rawCalls += 1;
    return { t: Date.now(), seq: this.rawCalls, data: JSON.parse(JSON.stringify(this.data)) as Record<string, unknown> };
  }

  async invoke(name: string, _params: Record<string, unknown>, signal: AbortSignal): Promise<SyscallResult> {
    this.started += 1;
    return new Promise<SyscallResult>((resolve) => {
      const timer = setTimeout(() => resolve({ ok: true, data: { reason: "nav_arrived" } }), 5000);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          this.aborted += 1;
          this.releaseReasons.push(typeof signal.reason === "string" ? signal.reason : "aborted");
          resolve({ ok: false, error: "aborted" });
        },
        { once: true },
      );
    });
  }
}

interface ScriptTurn {
  tool?: { name: string; args: Record<string, unknown> };
  content?: string;
}

function sse(turn: ScriptTurn): Response {
  const chunks: unknown[] = [];
  if (turn.tool !== undefined) {
    const payload = JSON.stringify(turn.tool.args);
    const half = Math.ceil(payload.length / 2);
    chunks.push({
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: `call_${turn.tool.name}`,
            type: "function",
            function: { name: turn.tool.name, arguments: payload.slice(0, half) },
          }],
        },
      }],
    });
    chunks.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: payload.slice(half) } }] } }] });
    chunks.push({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 120, completion_tokens: 12 } });
  } else {
    const text = turn.content ?? "收到。";
    chunks.push({ choices: [{ delta: { content: text } }] });
    chunks.push({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 90, completion_tokens: 8 } });
  }
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

class ScriptedLlm {
  readonly seen: Array<{ messages: ChatMessage[]; tools: string[] }> = [];
  private index = 0;

  constructor(private readonly script: ScriptTurn[], private readonly gate?: Promise<void>) {}

  readonly fetch = async (_input: string, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      messages: ChatMessage[];
      tools?: Array<{ function: { name: string } }>;
    };
    this.seen.push({ messages: body.messages, tools: (body.tools ?? []).map((tool) => tool.function.name) });
    const position = this.index;
    this.index += 1;
    if (position === 0 && this.gate !== undefined) await this.gate;
    const turn = this.script[Math.min(position, this.script.length - 1)] ?? { content: "收到。" };
    return sse(turn);
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function build(world: World, adapter: EnvironmentAdapter, foreLlm: ScriptedLlm, backgroundLlm: ScriptedLlm) {
  const mind = new MindRepo({ dir: world.work, autoPush: true });
  mind.open();
  const runtime = new RuntimeLoop({ adapter, mind, repoDisplay: REPO, brainIntervalMs: 0, tickMs: 20 });
  const runner = new MindTaskRunner({
    mind,
    llm: { baseUrl: "http://mock.local/v1", model: "mock-model" },
    manual: adapter.manual ?? "",
    situation: () => runtime.situationSnapshot(),
    latestRaw: () => runtime.latest,
    fetchImpl: backgroundLlm.fetch,
    onComplete: (result) => runtime.wakeL2(describeMindTaskResult(result)),
    clock: () => Date.now(),
  });
  const brain = new Brain({
    llm: { baseUrl: "http://mock.local/v1", model: "mock-model" },
    manual: adapter.manual ?? "",
    tools: {
      adapter,
      mind,
      latestRaw: () => runtime.latest,
      runSkill: async (skill, params) => runtime.startSkill(skill, params),
      callSyscall: (name, params) => runtime.startSyscall(name, params),
      mindTasks: { spawn: (input) => runner.spawn(input), status: () => runner.status() },
    },
    fetchImpl: foreLlm.fetch,
  });
  runtime.attachBrain(brain);
  return { mind, runtime, runner, brain };
}

// ---------------------------------------------------------------------------------------------------------------

describe("background mind task", () => {
  test("the foreground spawns and keeps walking; the background writes, commits, pushes and wakes it", async () => {
    const world = createWorld();
    worlds.push(world);
    const adapter = new BasicAdapter();
    const gate = deferred();
    const fore = new ScriptedLlm([
      {
        tool: {
          name: "spawn_mind_task",
          args: { goal: "写一个喝水的技能，渴的时候能自己喝水", files: ["skills/walk_long.js"], note: "角色现在很渴" },
        },
      },
      { content: "后台在写了，我先看看周围。" },
    ]);
    const background = new ScriptedLlm(
      [
        { tool: { name: "inspect_raw", args: { path: "state.name" } } },
        { tool: { name: "read_mind", args: { path: "skills/walk_long.js" } } },
        {
          tool: {
            name: "propose_module",
            args: {
              path: "skills/drink_water.js",
              code: DRINK_SKILL,
              commit_message: "学会渴了自己喝水",
              reason: "口渴一路涨到快见底，还没有喝水的技能",
            },
          },
        },
        { content: "写好了喝水的技能，需要时直接跑它就行。" },
      ],
      gate.promise,
    );
    const { mind, runtime, runner } = build(world, adapter, fore, background);

    await runtime.tick();
    // the foreground turn must finish while the background model is still held at its gate
    const turn = await Promise.race([
      runtime.runTurn("定时思考：看看现场"),
      Bun.sleep(3000).then(() => {
        throw new Error("the foreground turn was blocked by the background task");
      }),
    ]);
    expect(turn?.content).toContain("后台在写了");
    const spawnResult = fore.seen[1]?.messages.find((message) => message.role === "tool")?.content ?? "";
    expect(spawnResult).toContain('"status":"running"');
    expect(spawnResult).toContain('"id":"mt-');
    // the gate is still closed: nothing may have landed yet
    expect(git(world.work, ["log", "-1", "--format=%s"]).trim()).toBe("初始种子");

    gate.resolve();
    await runner.whenIdle();
    await runtime.whenBrainIdle();

    expect(git(world.work, ["log", "-1", "--format=%s"]).trim()).toBe("学会渴了自己喝水");
    expect(mind.listFiles()).toContain("skills/drink_water.js");
    expect(mind.sandbox.skillNames()).toContain("drink_water");
    const head = git(world.work, ["rev-parse", "HEAD"]).trim();
    expect(await waitForBareCommit(world, head)).toBe(head);

    // the engineer's context is clean: manual + goal + one view, and its own four tools only
    expect(background.seen[0]?.messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(background.seen[0]?.messages[0]?.content).toContain("《测试世界原语手册》");
    expect(background.seen[0]?.messages[0]?.content).toContain("软仓契约");
    expect(background.seen[0]?.messages[1]?.content).toContain("[后台任务]");
    expect(background.seen[0]?.messages[1]?.content).toContain("最近威胁");
    expect(background.seen[0]?.tools).toEqual(["inspect_raw", "read_mind", "propose_module", "revert_module", "delete_module"]);

    // the foreground was woken with the result, ready to run the new skill
    const wake = fore.seen.at(-1)?.messages.at(-1)?.content ?? "";
    expect(wake).toContain("后台编码任务已完成");
    expect(wake).toContain("drink_water");
    expect(runner.status().recent[0]?.status).toBe("done");
    expect(runner.status().recent[0]?.commits).toHaveLength(1);
  });

  test("the background engineer has no body: call_syscall and run_skill are not on its surface", async () => {
    const world = createWorld();
    worlds.push(world);
    const adapter = new BasicAdapter();
    const fore = new ScriptedLlm([{ content: "收到。" }]);
    const background = new ScriptedLlm([
      { tool: { name: "call_syscall", args: { name: "bandage", params: {} } } },
      { tool: { name: "run_skill", args: { skill: "walk_long", params: {} } } },
      { content: "我没有身体，只能写代码。" },
    ]);
    const { runtime, runner } = build(world, adapter, fore, background);

    const spawned = runner.spawn({ goal: "试着动一下手" });
    expect(spawned.ok).toBe(true);
    await runner.whenIdle();
    await runtime.whenBrainIdle();

    const toolMessages = background.seen[1]?.messages.filter((message) => message.role === "tool").map((message) => message.content ?? "") ?? [];
    const first = toolMessages[0] ?? "";
    expect(first).toContain("只有");
    expect(first).toContain("call_syscall");
    expect(background.seen[0]?.tools).toEqual(["inspect_raw", "read_mind", "propose_module", "revert_module", "delete_module"]);
    expect(runner.status().recent[0]?.status).toBe("done");
    expect(runner.status().recent[0]?.commits).toEqual([]);
  });

  test("single flight: one task at a time, three may wait, the fourth queued goal is refused with a reason", async () => {
    const world = createWorld();
    worlds.push(world);
    const mind = new MindRepo({ dir: world.work, autoPush: false });
    mind.open();
    const started: string[] = [];
    const gates = new Map<string, () => void>();
    const fetchImpl = async (_url: string, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages: ChatMessage[] };
      const first = body.messages[1]?.content ?? "";
      const goal = /\[后台任务\] (.+)/.exec(first)?.[1] ?? "";
      started.push(goal);
      if (goal === "A") {
        await new Promise<void>((resolve) => {
          gates.set(goal, resolve);
        });
      }
      return sse({ content: `完成 ${goal}` });
    };
    const runner = new MindTaskRunner({
      mind,
      llm: { baseUrl: "http://mock.local/v1", model: "mock-model" },
      manual: "《测试世界原语手册》",
      situation: () => "现场：测试",
      fetchImpl,
    });

    const a = runner.spawn({ goal: "A" });
    const b = runner.spawn({ goal: "B" });
    const c = runner.spawn({ goal: "C" });
    const d = runner.spawn({ goal: "D" });
    expect(a.ok).toBe(true);
    if (a.ok) expect(a.status).toBe("running");
    expect(b.ok).toBe(true);
    if (b.ok) expect(b.status).toBe("queued");
    expect(c.ok).toBe(true);
    expect(d.ok).toBe(true);
    if (d.ok) expect(d.status).toBe("queued");

    const refused = runner.spawn({ goal: "E" });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toContain("排满");

    expect(runner.status().active?.goal).toBe("A");
    expect(runner.status().queued.map((entry) => entry.goal)).toEqual(["B", "C", "D"]);

    // the pi-agent loop opens its first request on the next microtask, so give it one beat before releasing the gate
    await Bun.sleep(20);
    gates.get("A")?.();
    await runner.whenIdle();

    expect(started).toEqual(["A", "B", "C", "D"]);
    expect(runner.status().recent).toHaveLength(4);
    expect(runner.status().recent.map((result) => result.status)).toEqual(["done", "done", "done", "done"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("PzAdapter sustained intent", () => {
  interface BridgeCalls {
    intent: number;
    state: number;
    release: number;
    releaseReasons: string[];
  }

  function navBridge(options: { finishAfterRenewals: number; finishReason: string; leaseWindowMs?: number }) {
    const calls: BridgeCalls = { intent: 0, state: 0, release: 0, releaseReasons: [] };
    const posts: Array<Record<string, unknown>> = [];
    let seq = 0;
    let renewals = 0;
    let alive = false;
    let lastPostAt = 0;
    let release: { reason: string } | null = null;
    const leaseWindow = options.leaseWindowMs ?? 80;

    const reply = (body: Record<string, unknown>): Response =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

    const fetchImpl: FetchLike = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === "/ctl/intent") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calls.intent += 1;
        if (calls.intent > 1) renewals += 1;
        posts.push(body);
        seq += 1;
        alive = true;
        lastPostAt = Date.now();
        return reply({ ok: true, accepted: true, seq });
      }
      if (path === "/ctl/state") {
        calls.state += 1;
        if (alive && renewals >= options.finishAfterRenewals) {
          alive = false;
          release = { reason: options.finishReason };
        }
        if (alive && Date.now() - lastPostAt > leaseWindow) {
          alive = false;
          release = { reason: "lease_expired" };
        }
        return reply({
          ok: true,
          seq,
          intent: alive ? { kind: "navigate", seq } : null,
          lastRelease: release ?? { reason: "" },
        });
      }
      if (path === "/ctl/release") {
        calls.release += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as { reason?: string };
        calls.releaseReasons.push(typeof body.reason === "string" ? body.reason : "");
        alive = false;
        release = { reason: typeof body.reason === "string" ? body.reason : "" };
        return reply({ ok: true });
      }
      return reply({ ok: false, error: "no_such_endpoint" });
    };

    return { fetch: fetchImpl, calls, posts };
  }

  test("a long navigation keeps renewing its lease and reports the release reason", async () => {
    const bridge = navBridge({ finishAfterRenewals: 6, finishReason: "nav_arrived" });
    const adapter = new PzAdapter({ fetchImpl: bridge.fetch, renewMs: 30, pollMs: 5 });
    const started = Date.now();

    const result = await adapter.invoke("nav_head", { dir: "北", dist: 20 }, new AbortController().signal);

    expect(result.ok).toBe(true);
    expect((result.data as { reason: string }).reason).toBe("nav_arrived");
    // the lease never lapsed: six renewals arrived inside the bridge's window
    expect(bridge.posts.length).toBeGreaterThanOrEqual(7);
    expect(bridge.posts.every((body) => body.ttlMs === 12000)).toBe(true);
    expect(bridge.posts.every((body) => JSON.stringify(body) === JSON.stringify(bridge.posts[0]))).toBe(true);
    expect(bridge.calls.release).toBe(0);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("a blocked navigation is a failure with the bridge's own reason", async () => {
    const bridge = navBridge({ finishAfterRenewals: 0, finishReason: "blocked_by_zombies" });
    const adapter = new PzAdapter({ fetchImpl: bridge.fetch, renewMs: 50, pollMs: 5 });

    const result = await adapter.invoke("nav_goto", { x: 10, y: 20 }, new AbortController().signal);

    expect(result.ok).toBe(false);
    expect(result.error).toBe("blocked_by_zombies");
    expect((result.data as { reason: string }).reason).toBe("blocked_by_zombies");
  });

  test("an abort releases the body at once instead of waiting out the order", async () => {
    const bridge = navBridge({ finishAfterRenewals: Number.POSITIVE_INFINITY, finishReason: "", leaseWindowMs: 60_000 });
    const adapter = new PzAdapter({ fetchImpl: bridge.fetch, renewMs: 30, pollMs: 5 });
    const controller = new AbortController();

    const pending = adapter.invoke("nav_head", { dir: "南", dist: 50 }, controller.signal);
    await Bun.sleep(80);
    expect(bridge.calls.intent).toBeGreaterThan(1); // the lease was kept alive until the abort
    controller.abort();

    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.error).toBe("aborted");
    expect(bridge.calls.release).toBe(1);
    expect(bridge.calls.releaseReasons[0]).toBe("aborted");
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("the 4 Hz loop over a sustained syscall", () => {
  test("a 5 s nav_head never blocks the guard: a threat at 300 ms releases and retreats at once", async () => {
    const world = createWorld();
    worlds.push(world);
    const adapter = new SlowAdapter();
    const fore = new ScriptedLlm([{ content: "被拦下了，先退开。" }]);
    const background = new ScriptedLlm([{ content: "收到。" }]);
    const { runtime } = build(world, adapter, fore, background);
    const events: RuntimeEvent[] = [];
    runtime.subscribe((event) => events.push(event));

    await runtime.tick();
    runtime.startSkill("walk_long", {});
    await runtime.tick(); // the first line: a toast
    await runtime.tick(); // the nav_head syscall is started, never awaited
    expect(adapter.started).toBe(1);
    expect(runtime.getState().activeSkill?.name).toBe("walk_long");

    const rawBefore = adapter.rawCalls;
    const walking = performance.now();
    await runtime.tick();
    const walkingMs = performance.now() - walking;
    expect(walkingMs).toBeLessThan(1000);
    expect(adapter.rawCalls).toBe(rawBefore + 1);
    expect(adapter.started).toBe(1);
    expect(runtime.getState().activeSkill?.name).toBe("walk_long");

    // a zombie at arm's length 300 ms into the walk
    adapter.data.state.nearestZombies = [{ distance: 0.6, x: 1, y: 1 }];
    const preempt = performance.now();
    await runtime.tick();
    const preemptMs = performance.now() - preempt;

    expect(preemptMs).toBeLessThan(1000); // it never waited out the 5 s walk
    expect(adapter.aborted).toBe(1);
    expect(adapter.releaseReasons[0]).toBe("preempted");
    expect(runtime.getState().activeSkill).toBeNull();
    expect(runtime.getState().toasts[0]?.text).toBe("打断：有东西贴到脸上了");
    expect(runtime.getState().toasts[0]?.kind).toBe("warn");
    expect(adapter.started).toBe(2); // the guard's own retreat took the body
    expect(events.some((event) => event.type === "activeSkill" && event.skill === null)).toBe(true);

    await runtime.whenBrainIdle();
    const wake = fore.seen.at(-1)?.messages.at(-1)?.content ?? "";
    expect(wake).toContain("刚打断了一个技能");
    runtime.stop();
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("HUD formatting", () => {
  test("vitals that are 0–1 become percentages and English room names speak Chinese", async () => {
    const overlay = (await import(pathToFileURL(join(import.meta.dir, "../public/overlay.js")).href)) as {
      vitalRows: (snapshot: unknown) => Array<{ key: string; value: string }>;
      roomLabel: (name: unknown) => string;
      characterCard: (snapshot: unknown) => { location: string } | null;
    };

    const rows = overlay.vitalRows({
      vitals: { endurance: 1, fatigue: 0.29, hunger: 0.23, thirst: 0.21, inventoryWeight: 7.27, maxWeight: 12 },
    });
    expect(rows.map((row) => `${row.key} ${row.value}`)).toEqual([
      "体力 100%",
      "疲劳 29%",
      "饥饿 23%",
      "口渴 21%",
      "负重 7.27",
      "负重上限 12",
    ]);

    // the soft layer may already use the audience's labels; those keys are covered too
    expect(overlay.vitalRows({ vitals: { 体力: 1, 疲劳: 0.29 } }).map((row) => row.value)).toEqual(["100%", "29%"]);
    // a nested signal (the mind added `needs` booleans) is not a vital and never prints as [object Object]
    expect(overlay.vitalRows({ vitals: { endurance: 0.5, needs: { hungry: true } } })).toEqual([{ key: "体力", value: "50%" }]);

    expect(overlay.roomLabel("laundry")).toBe("洗衣房");
    expect(overlay.roomLabel("LivingRoom")).toBe("客厅");
    expect(overlay.roomLabel("bathroom")).toBe("浴室");
    expect(overlay.roomLabel("outside")).toBe("室外");
    expect(overlay.roomLabel("厨房")).toBe("厨房");
    expect(
      overlay.characterCard({ character: { name: "Lena", generation: 1, day: 3, clock: "19:17", location: "bathroom" } })?.location,
    ).toBe("浴室");
  });
});
