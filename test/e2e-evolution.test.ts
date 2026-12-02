/**
 * The whole loop, offline: a mock world, a mock model, a throwaway git repository, and the real runtime.
 *
 * The four scenes are the four things the self-evolution path has to survive:
 *   1. a hidden raw field → inspect_raw → rewrite perception → a real commit + push → the stream sees it;
 *   2. a new parameterized coroutine skill → registered by its own commit → run by L2 → bottom-left lines;
 *   3. a threat injected mid-coroutine → the guard preempts, the coroutine is abandoned, L2 is woken;
 *   4. one slot throwing three times in a row → only that one file is rolled back, everything else keeps going.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MindRepo } from "../src/core/mind-repo";
import { Brain, type ChatMessage } from "../src/core/brain";
import { RuntimeLoop, type RuntimeEvent } from "../src/core/runtime-loop";
import type { EnvironmentAdapter, RawSnapshot, SyscallResult, SyscallSpec } from "../src/core/adapter";

const REPO = "github.com/maxesisnclaw/myelin-pz-mind";

// ---------------------------------------------------------------------------------------------------------------
// the seed soft layer
// ---------------------------------------------------------------------------------------------------------------

const LIB = `export function roundTo(value, digits) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const factor = Math.pow(10, digits);
  return Math.round(number * factor) / factor;
}

export function awayFrom(origin, zombies, fallback) {
  let sumX = 0;
  let sumY = 0;
  for (const zombie of Array.isArray(zombies) ? zombies : []) {
    const zx = Number(zombie.x);
    const zy = Number(zombie.y);
    if (!Number.isFinite(zx) || !Number.isFinite(zy)) continue;
    sumX += origin.x - zx;
    sumY += origin.y - zy;
  }
  if (sumX === 0 && sumY === 0) return fallback;
  const angle = Math.atan2(sumY, sumX);
  const index = ((Math.round(angle / (Math.PI / 4)) % 8) + 8) % 8;
  return ["东", "东南", "南", "西南", "西", "西北", "北", "东北"][index];
}
`;

const VIEW = `export function project(raw) {
  const data = raw || {};
  const state = data.state || {};
  const control = data.control || {};
  const wounds = Array.isArray(state.injuries) ? state.injuries : [];
  const zombies = Array.isArray(state.nearestZombies) ? state.nearestZombies : [];
  let nearest = null;
  for (const zombie of zombies) {
    const distance = Number(zombie.distance);
    if (!Number.isFinite(distance)) continue;
    if (nearest === null || distance < nearest) nearest = distance;
  }
  const health = lib.roundTo(state.bodyHealth, 0);
  const weight = lib.roundTo(state.inventoryWeight, 1);
  const bleeding = wounds.filter((wound) => wound.bleeding === true && wound.bandaged !== true).length;
  const place = state.isOutside === true ? "室外" : "室内 " + String(state.roomName || "");
  const threatText = nearest === null ? "附近安静" : "最近威胁 " + String(nearest) + " 格";
  return {
    summaryText: String(state.name || "我") + " 生命 " + String(health) + "% " + place + " " + threatText,
    signals: {
      vitals: { 生命: health, 负重: weight, 流血: bleeding },
      threat: { nearest: nearest, armed: control.armed === true },
      place: state.roomName || null
    }
  };
}
`;

/** The rewrite L2 sends in scene 1: the same frame plus the field the summary used to drop. */
const VIEW_WITH_HIDDEN = `export function project(raw) {
  const data = raw || {};
  const state = data.state || {};
  const control = data.control || {};
  const wounds = Array.isArray(state.injuries) ? state.injuries : [];
  const zombies = Array.isArray(state.nearestZombies) ? state.nearestZombies : [];
  let nearest = null;
  for (const zombie of zombies) {
    const distance = Number(zombie.distance);
    if (!Number.isFinite(distance)) continue;
    if (nearest === null || distance < nearest) nearest = distance;
  }
  const health = lib.roundTo(state.bodyHealth, 0);
  const weight = lib.roundTo(state.inventoryWeight, 1);
  const bleeding = wounds.filter((wound) => wound.bleeding === true && wound.bandaged !== true).length;
  const hidden = state.hiddenCache === undefined ? null : String(state.hiddenCache);
  const place = state.isOutside === true ? "室外" : "室内 " + String(state.roomName || "");
  const threatText = nearest === null ? "附近安静" : "最近威胁 " + String(nearest) + " 格";
  const hiddenText = hidden === null ? "" : " 线索 " + hidden;
  return {
    summaryText: String(state.name || "我") + " 生命 " + String(health) + "% " + place + " " + threatText + hiddenText,
    signals: {
      vitals: { 生命: health, 负重: weight, 流血: bleeding },
      threat: { nearest: nearest, armed: control.armed === true },
      place: state.roomName || null,
      线索: hidden
    }
  };
}
`;

const GUARD = `export function step(view, raw, mem) {
  const threat = (view && view.signals && view.signals.threat) || {};
  const nearest = typeof threat.nearest === "number" ? threat.nearest : Infinity;
  if (nearest < 1.2) {
    const state = (raw && raw.state) || {};
    const zombies = Array.isArray(state.nearestZombies) ? state.nearestZombies : [];
    const away = lib.awayFrom({ x: Number(state.x) || 0, y: Number(state.y) || 0 }, zombies, "北");
    return { interrupt: true, reason: "有东西贴到脸上了", action: { name: "nav_head", params: { dir: away, dist: 6 } } };
  }
  return { interrupt: false, reason: "", action: null };
}
`;

const TACTICS = `export function step(view, raw, mem) {
  const threat = (view && view.signals && view.signals.threat) || {};
  const nearest = typeof threat.nearest === "number" ? threat.nearest : Infinity;
  if (nearest > 8) return { action: null, reason: "附近安静" };
  if (nearest < 5 && threat.armed === true) {
    return { action: { name: "combat_stance", params: { stance: "clear_pocket" } }, reason: "手里有家伙" };
  }
  return { action: null, reason: "先看着" };
}
`;

const MOTION = `export function step(view, raw, mem) {
  return { action: null, reason: "走路就交给导航" };
}
`;

const IDLE = `export function step(view, raw, mem) {
  const vitals = (view && view.signals && view.signals.vitals) || {};
  if (Number(vitals.生命) < 30) {
    return { action: { name: "bandage", params: { emergency: true } }, reason: "伤太重了" };
  }
  return { action: null, reason: "无事可做" };
}
`;

const PATROL = `export const SKILL_META = { name: "patrol", description: "在屋里走一圈看看", params: {} };

export function* run(params, ctx) {
  yield ctx.emit("巡逻一圈", "act");
  const first = yield ctx.call("nav_head", { dir: "北", dist: 3 });
  yield ctx.emit("走到北边", "act");
  const second = yield ctx.call("nav_head", { dir: "南", dist: 3 });
  return ctx.done("走完了：" + String(first && first.ok) + "/" + String(second && second.ok));
}
`;

/** The skill L2 writes in scene 2: parameters declared, two atomic calls, one gain line. */
const SMART_MEDICAL = `export const SKILL_META = {
  name: "smart_medical",
  description: "进屋先翻医疗用品：走到最近的柜子，把绷带和缝合针装进包里",
  params: { room: "要翻的房间名" }
};

export function* run(params, ctx) {
  const options = params || {};
  const view = ctx.view() || {};
  const place = (view.signals && view.signals.place) || "储物间";
  yield ctx.emit("去" + String(options.room || place) + "翻医疗用品", "act");
  const containers = ((ctx.raw() || {}).containers || {}).containers || [];
  if (containers.length === 0) return ctx.done("附近没有柜子");
  const box = containers[0];
  const approach = yield ctx.call("nav_approach", { x: box.x, y: box.y });
  if (!approach || approach.ok !== true) return ctx.done("过不去");
  const taken = yield ctx.call("transfer_item", { itemId: 7, from: box.containerKey, to: "inventory" });
  if (taken && taken.ok === true) yield ctx.emit("+1 绷带", "gain");
  return ctx.done("拿到医疗用品");
}
`;

/** The tactics L2 writes in scene 4: fine on an empty world, throws on a heavy load. */
const BROKEN_TACTICS = `export function step(view, raw, mem) {
  const vitals = (view && view.signals && view.signals.vitals) || {};
  if (Number(vitals.负重) > 100) throw new Error("负重数值读坏了");
  return { action: null, reason: "没事" };
}
`;

const SEED: Array<{ path: string; code: string }> = [
  { path: "lib/help.js", code: LIB },
  { path: "perception/view.js", code: VIEW },
  { path: "reflex/guard.js", code: GUARD },
  { path: "reflex/tactics.js", code: TACTICS },
  { path: "reflex/motion.js", code: MOTION },
  { path: "reflex/idle.js", code: IDLE },
  { path: "skills/patrol.js", code: PATROL },
];

// ---------------------------------------------------------------------------------------------------------------
// a throwaway world: a bare repository, a clone, one seed commit
// ---------------------------------------------------------------------------------------------------------------

interface World {
  root: string;
  bare: string;
  work: string;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function createWorld(): World {
  const root = mkdtempSync(join(tmpdir(), "myelin-e2e-"));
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

const worlds: World[] = [];

afterEach(() => {
  while (worlds.length > 0) {
    const world = worlds.pop();
    if (world) {
      try {
        rmSync(world.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
      } catch (error) {
        // a git child may still hold the directory for a moment; the temp dir is not worth failing a test over
      }
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------
// the mock environment and the mock model
// ---------------------------------------------------------------------------------------------------------------

function baseWorld(): Record<string, unknown> {
  return {
    state: {
      name: "Tester",
      bodyHealth: 86,
      inventoryWeight: 8.4,
      x: 100,
      y: 200,
      isOutside: false,
      roomName: "厨房",
      injuries: [],
      nearestZombies: [],
      hiddenCache: "冰箱后面塞着三卷绷带",
    },
    inventory: { items: [] },
    control: { frame: 1, armed: true },
    containers: { containers: [{ containerKey: "box:1", x: 101, y: 201, distance: 1.2, itemCount: 2, items: [] }] },
  };
}

class MockAdapter implements EnvironmentAdapter {
  readonly name = "mock-world";
  readonly manual = "《测试世界原语手册》\n世界是一个格子图：raw().data.state 是角色本体，containers 是附近的柜子，原子操作是 nav_head / nav_approach / transfer_item / bandage。";
  readonly syscalls: readonly SyscallSpec[] = [
    { name: "nav_head", description: "walk", paramsSchema: { type: "object" } },
    { name: "nav_approach", description: "walk to an object", paramsSchema: { type: "object" } },
    { name: "transfer_item", description: "move an item", paramsSchema: { type: "object" } },
    { name: "bandage", description: "bandage", paramsSchema: { type: "object" } },
  ];
  readonly calls: Array<{ name: string; params: Record<string, unknown> }> = [];
  data: Record<string, unknown> = baseWorld();
  private seq = 0;

  async raw(): Promise<RawSnapshot> {
    this.seq += 1;
    return { t: Date.now(), seq: this.seq, data: JSON.parse(JSON.stringify(this.data)) as Record<string, unknown> };
  }

  async invoke(name: string, params: Record<string, unknown>): Promise<SyscallResult> {
    this.calls.push({ name, params: JSON.parse(JSON.stringify(params)) as Record<string, unknown> });
    return { ok: true, data: { accepted: name } };
  }
}

interface ScriptedTurn {
  tool?: { name: string; args: Record<string, unknown> };
  content?: string;
}

function sse(turn: ScriptedTurn): Response {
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
    chunks.push({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: payload.slice(half) } }] } }],
    });
    chunks.push({
      choices: [{ delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 400, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 256 } },
    });
  } else {
    const text = turn.content ?? "收到。";
    chunks.push({ choices: [{ delta: { content: text.slice(0, 2) } }] });
    chunks.push({ choices: [{ delta: { content: text.slice(2) } }] });
    chunks.push({
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 300, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 128 } },
    });
  }
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

class ScriptedLlm {
  readonly requests: Array<{ messages: ChatMessage[]; model: string }> = [];
  private index = 0;
  constructor(private readonly script: ScriptedTurn[]) {}

  readonly fetch = async (_url: string, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { messages: ChatMessage[]; model: string };
    this.requests.push({ messages: body.messages, model: body.model });
    const turn = this.script[Math.min(this.index, this.script.length - 1)] ?? { content: "收到。" };
    this.index += 1;
    return sse(turn);
  };
}

function toolMessages(request: { messages: ChatMessage[] }): ChatMessage[] {
  return request.messages.filter((message) => message.role === "tool");
}

function build(world: World, adapter: MockAdapter, llm: ScriptedLlm, options: { autoPush?: boolean } = {}) {
  const mind = new MindRepo({ dir: world.work, autoPush: options.autoPush === true });
  mind.open();
  const runtime = new RuntimeLoop({
    adapter,
    mind,
    repoDisplay: REPO,
    brainIntervalMs: 0,
    tickMs: 20,
    clock: () => Date.now(),
  });
  const brain = new Brain({
    llm: { baseUrl: "http://mock.local/v1", model: "mock-model" },
    manual: adapter.manual,
    // these scenes exercise the synchronous write path itself, which only a review turn (or this test) gets
    allowDirectPropose: true,
    maxToolRounds: 8,
    tools: {
      adapter,
      mind,
      latestRaw: () => runtime.latest,
      runSkill: async (skill, params) => runtime.startSkill(skill, params),
    },
    fetchImpl: llm.fetch,
  });
  runtime.attachBrain(brain);
  const events: RuntimeEvent[] = [];
  runtime.subscribe((event) => events.push(event));
  return { mind, runtime, brain, events };
}

async function waitForBareCommit(world: World, sha: string): Promise<string> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const pushed = git(world.work, ["--git-dir", world.bare, "rev-parse", "refs/heads/main"]).trim();
    if (pushed === sha) return pushed;
    await Bun.sleep(50);
  }
  return git(world.work, ["--git-dir", world.bare, "rev-parse", "refs/heads/main"]).trim();
}

// ---------------------------------------------------------------------------------------------------------------

describe("end to end: the mind rewrites itself while the loop runs", () => {
  test("a hidden raw field becomes a rewrite, a real commit pushed to the bare repo, and a commit event", async () => {
    const world = createWorld();
    worlds.push(world);
    const adapter = new MockAdapter();
    const llm = new ScriptedLlm([
      { tool: { name: "inspect_raw", args: { path: "state.hiddenCache" } } },
      {
        tool: {
          name: "propose_module",
          args: {
            path: "perception/view.js",
            code: VIEW_WITH_HIDDEN,
            commit_message: "看得见冰箱后面藏的东西了",
            reason: "摘要一直漏掉柜子里的线索",
          },
        },
      },
      {
        tool: {
          name: "propose_module",
          args: {
            path: "skills/smart_medical.js",
            code: SMART_MEDICAL,
            commit_message: "学会进屋先翻医疗用品",
            reason: "受伤之后能自己去拿绷带和缝合针",
          },
        },
      },
      { tool: { name: "run_skill", args: { skill: "smart_medical", params: { room: "厨房" } } } },
      { content: "先看原始数据，再把视图补上；新技能已经派出去了。" },
    ]);
    const { mind, runtime, events } = build(world, adapter, llm, { autoPush: true });

    await runtime.tick();
    expect(runtime.getState().summaryText).not.toContain("冰箱后面");

    await runtime.runTurn("定时思考：看看现场");

    // the model got the raw field back before it wrote anything
    expect(llm.requests).toHaveLength(5);
    const inspected = toolMessages(llm.requests[1]!)[0];
    expect(inspected?.content).toContain("冰箱后面塞着三卷绷带");
    expect(llm.requests[1]!.messages.some((message) => message.role === "assistant" && message.tool_calls !== undefined)).toBe(true);

    // both modules are real commits in the mind repository
    const log = git(world.work, ["log", "--format=%s"]).trim().split("\n");
    expect(log[0]).toBe("学会进屋先翻医疗用品");
    expect(log[1]).toBe("看得见冰箱后面藏的东西了");
    expect(mind.listFiles()).toContain("skills/smart_medical.js");
    expect(mind.sandbox.skillNames()).toContain("smart_medical");

    // the new perception is already live
    await runtime.tick();
    expect(runtime.getState().summaryText).toContain("冰箱后面塞着三卷绷带");

    // the push reached the bare repo, and the stream got the card's payload without a hash
    const head = git(world.work, ["rev-parse", "HEAD"]).trim();
    expect(await waitForBareCommit(world, head)).toBe(head);
    const commitEvent = events.filter((event) => event.type === "commitEvent").at(-1);
    expect(commitEvent).toBeDefined();
    if (commitEvent?.type === "commitEvent") {
      expect(commitEvent.commit.message).toBe("学会进屋先翻医疗用品");
      expect(commitEvent.commit.repoDisplay).toBe(REPO);
      expect("sha" in commitEvent.commit).toBe(false);
      expect(commitEvent.commit.message).not.toMatch(/[0-9a-f]{7,}/);
    }

    // the runtime is already running the new coroutine, one yield per tick
    expect(runtime.getState().activeSkill?.name).toBe("smart_medical");
    for (let tick = 0; tick < 8; tick += 1) await runtime.tick();

    const state = runtime.getState();
    expect(state.activeSkill).toBeNull();
    expect(state.toasts.map((toast) => toast.text)).toContain("+1 绷带");
    expect(state.toasts.find((toast) => toast.text === "+1 绷带")?.kind).toBe("gain");
    expect(state.toasts.map((toast) => toast.text)).toContain("去厨房翻医疗用品");
    expect(adapter.calls.map((call) => call.name)).toEqual(["nav_approach", "transfer_item"]);
    expect(state.summaryText).toContain("冰箱后面");
    expect(state.tokens.cacheRead).toBeGreaterThanOrEqual(1152);
    await runtime.whenBrainIdle();
  });

  test("a threat injected mid-coroutine makes the guard preempt it and wakes the thinking layer", async () => {
    const world = createWorld();
    worlds.push(world);
    const adapter = new MockAdapter();
    const llm = new ScriptedLlm([{ content: "先退开，安全了再说。" }]);
    const { runtime, events } = build(world, adapter, llm);

    await runtime.tick();
    const started = runtime.startSkill("patrol", {});
    expect(started.ok).toBe(true);

    await runtime.tick(); // the skill's first line
    await runtime.tick(); // nav_head north
    await runtime.tick(); // the second line
    expect(adapter.calls.filter((call) => call.name === "nav_head")).toHaveLength(1);
    expect(runtime.getState().activeSkill?.name).toBe("patrol");

    // a zombie at arm's length, between two yields
    const data = adapter.data as { state: { nearestZombies: unknown[] } };
    data.state.nearestZombies = [{ distance: 0.8, x: 101, y: 200, knockedDown: false }];
    await runtime.tick();

    const state = runtime.getState();
    expect(state.activeSkill).toBeNull();
    expect(state.toasts[0]?.text).toBe("打断：有东西贴到脸上了");
    expect(state.toasts[0]?.kind).toBe("warn");
    // the guard's own action ran, and the coroutine's second step never did
    expect(adapter.calls.filter((call) => call.name === "nav_head")).toHaveLength(2);
    expect(events.some((event) => event.type === "activeSkill" && event.skill === null)).toBe(true);

    await runtime.whenBrainIdle();
    expect(llm.requests).toHaveLength(1);
    const trigger = llm.requests[0]!.messages[llm.requests[0]!.messages.length - 1]?.content ?? "";
    expect(trigger).toContain("打断了一个技能");
    expect(llm.requests[0]!.messages[0]?.role).toBe("system");
    expect(llm.requests[0]!.messages[0]?.content).toContain("《测试世界原语手册》");
  });

  test("three faults in one slot roll back that one file, and nothing else stops", async () => {
    const world = createWorld();
    worlds.push(world);
    const adapter = new MockAdapter();
    const llm = new ScriptedLlm([{ content: "收到。" }]);
    const { mind, runtime } = build(world, adapter, llm);

    await runtime.tick();
    const viewBefore = readFileSync(join(world.work, "perception/view.js"), "utf8");
    const guardBefore = readFileSync(join(world.work, "reflex/guard.js"), "utf8");
    const patrolBefore = readFileSync(join(world.work, "skills/patrol.js"), "utf8");

    mind.proposeChange({
      path: "reflex/tactics.js",
      code: BROKEN_TACTICS,
      message: "战术先记住负重",
      reason: "试着让战术读负重",
    });

    const data = adapter.data as { state: { inventoryWeight: number } };
    data.state.inventoryWeight = 150;

    await runtime.tick();
    await runtime.tick();
    await runtime.tick();

    const tactics = runtime.getState().modules.find((module) => module.path === "reflex/tactics.js");
    expect(tactics?.totalFaults).toBe(3);
    expect(tactics?.consecutiveFaults).toBe(0);
    expect(tactics?.healthy).toBe(true);

    const subject = git(world.work, ["log", "-1", "--format=%s"]).trim();
    expect(subject.startsWith("revert(reflex/tactics.js):")).toBe(true);
    const touched = git(world.work, ["show", "--name-only", "--format=", "HEAD"])
      .trim()
      .split("\n")
      .filter((line) => line.length > 0)
      .sort();
    expect(touched).toEqual(["manifest.json", "reflex/tactics.js"]);

    expect(readFileSync(join(world.work, "reflex/tactics.js"), "utf8")).not.toContain("负重数值读坏了");
    expect(readFileSync(join(world.work, "perception/view.js"), "utf8")).toBe(viewBefore);
    expect(readFileSync(join(world.work, "reflex/guard.js"), "utf8")).toBe(guardBefore);
    expect(readFileSync(join(world.work, "skills/patrol.js"), "utf8")).toBe(patrolBefore);

    // the rest of the board still works: perception still projects, and a skill still runs
    await runtime.tick();
    expect(runtime.getState().summaryText).toContain("Tester");
    runtime.startSkill("patrol", {});
    for (let tick = 0; tick < 4; tick += 1) await runtime.tick();
    expect(runtime.getState().toasts.map((toast) => toast.text)).toContain("巡逻一圈");
    expect(runtime.getState().modules.filter((module) => module.consecutiveFaults > 0)).toEqual([]);
    await runtime.whenBrainIdle();
  });

  test("a proposal that fails the gates writes nothing and leaves the worktree clean", async () => {
    const world = createWorld();
    worlds.push(world);
    const adapter = new MockAdapter();
    const llm = new ScriptedLlm([
      {
        tool: {
          name: "propose_module",
          args: {
            path: "perception/view.js",
            code: "export function project(raw) {\n  return process.env;\n}\n",
            commit_message: "这个不该落地",
            reason: "门禁检查",
          },
        },
      },
      { content: "写错了，下次再来。" },
    ]);
    const { runtime, events } = build(world, adapter, llm);

    await runtime.tick();
    await runtime.runTurn("试着改一下视图");

    expect(git(world.work, ["status", "--porcelain"]).trim()).toBe("");
    expect(git(world.work, ["log", "-1", "--format=%s"]).trim()).toBe("初始种子");
    expect(events.some((event) => event.type === "commitEvent")).toBe(false);
    const toolResult = toolMessages(llm.requests[1]!)[0];
    expect(toolResult?.content).toContain("static gate refused");
  });
});
