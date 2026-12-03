import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EnvironmentAdapter, EnvironmentChange, RawSnapshot, SyscallResult } from "../src/core/adapter";
import { Brain } from "../src/core/brain";
import { EnvironmentChangelogStore } from "../src/core/env-changelog";
import { FlightRecorder } from "../src/core/flight-recorder";
import { MindRepo } from "../src/core/mind-repo";
import { MindTaskRunner } from "../src/core/mind-task";
import { RuntimeLoop } from "../src/core/runtime-loop";

const SEED = join(import.meta.dir, "fixtures", "mind-seed");
const temps: string[] = [];

function freshMindRepo(): { dir: string; repo: MindRepo } {
  const dir = mkdtempSync(join(tmpdir(), "myelin-lifecycle-"));
  temps.push(dir);
  cpSync(SEED, dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["add", "--all"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "seed"], { cwd: dir, stdio: "ignore" });
  const repo = new MindRepo({ dir, autoPush: false });
  repo.open();
  return { dir, repo };
}

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function jsonResp(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

describe("MindRepo.deleteFile", () => {
  test("retires a skill with a real commit, updates manifest, and refuses deleting core modules", () => {
    const { dir, repo } = freshMindRepo();
    repo.proposeChange({
      path: "skills/old_walk.js",
      code: "export const SKILL_META = { name: 'old_walk', description: 'temp', params: {} };\nexport function* run(p, ctx) { return ctx.done('ok'); }\n",
      message: "临时加一个旧走路技能",
      reason: "test",
    });
    expect(repo.listFiles()).toContain("skills/old_walk.js");

    const deleted = repo.deleteFile("skills/old_walk.js", "已被合并", "清理多余的旧走路技能");
    expect(deleted.kind).toBe("delete");
    expect(repo.listFiles()).not.toContain("skills/old_walk.js");
    expect(existsSync(join(dir, "skills/old_walk.js"))).toBe(false);

    expect(() => repo.deleteFile("perception/view.js", "bad")).toThrow(/cannot delete core module/);
    expect(() => repo.deleteFile("reflex/guard.js", "bad")).toThrow(/cannot delete core module/);
  });

  test("refuses deleting a lib helper if removing it fails sandbox load validation", () => {
    const { dir, repo } = freshMindRepo();
    repo.proposeChange({
      path: "lib/needed.js",
      code: "export function answer() { return 42; }\n",
      message: "加一个共享库",
      reason: "test",
    });
    repo.proposeChange({
      path: "perception/view.js",
      code: "const VAL = lib.answer();\nexport function project(raw) { return { summaryText: String(VAL), signals: {} }; }\n",
      message: "使用共享库",
      reason: "test",
    });

    expect(() => repo.deleteFile("lib/needed.js", "try delete")).toThrow(/sandbox gate refused/);
    expect(existsSync(join(dir, "lib/needed.js"))).toBe(true);
  });

  test("supports knowledge/*.md cross-generation docs without entering JS sandbox", () => {
    const { dir, repo } = freshMindRepo();
    const added = repo.proposeChange({
      path: "knowledge/survival.md",
      code: "# 实战心得\n- 平时步行，不要在街上狂奔引尸潮。\n",
      message: "记下一条安静甩怪的实战心得",
      reason: "cross-gen knowledge",
    });
    expect(added.kind).toBe("add");
    expect(repo.listFiles()).toContain("knowledge/survival.md");
    expect(repo.inspectPath("knowledge/survival.md").code).toContain("平时步行");

    repo.proposeChange({
      path: "knowledge/survival.md",
      code: "# 实战心得\n- 绕建筑与进屋关门能断视线。\n",
      message: "更新断视线心得",
      reason: "update doc",
    });
    const reverted = repo.revertFile("knowledge/survival.md", "回退旧版");
    expect(reverted.kind).toBe("revert");
    expect(repo.inspectPath("knowledge/survival.md").code).toContain("平时步行");

    const deleted = repo.deleteFile("knowledge/survival.md", "已合并", "清理旧攻略");
    expect(deleted.kind).toBe("delete");
    expect(repo.listFiles()).not.toContain("knowledge/survival.md");
    expect(existsSync(join(dir, "knowledge/survival.md"))).toBe(false);
  });
});

describe("EnvironmentChangelogStore & FlightRecorder in RuntimeLoop", () => {
  test("announces unseen environment changes once across restarts and includes 30s flight trace in review", async () => {
    const { dir, repo } = freshMindRepo();
    const stateFile = join(dir, "seen-env-changes.json");
    const store = new EnvironmentChangelogStore(stateFile);
    let now = 1_000_000;

    const changes: EnvironmentChange[] = [
      { id: "chg-1", at: "2026-12-03", summary: "新角色现在默认穿着初始衣鞋。" },
    ];
    const adapter: EnvironmentAdapter = {
      name: "stub",
      manual: "stub manual",
      changelog: changes,
      syscalls: [{ name: "step", description: "move", paramsSchema: { type: "object" } }],
      async raw(): Promise<RawSnapshot> {
        return { t: now, seq: 1, data: { state: { health: 60, nearestZombies: [] } } };
      },
      async invoke(): Promise<SyscallResult> {
        return { ok: false, error: "door locked" };
      },
    };

    const seenUserMessages: string[] = [];
    const brain = new Brain({
      llm: { baseUrl: "http://mock.local/v1", model: "mock", apiKey: "k" },
      manual: "stub manual",
      tools: { adapter, mind: repo, latestRaw: () => ({ t: now, seq: 1, data: {} }), runSkill: async () => ({ ok: true }) },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ role: string; content: string }> };
        const lastUser = [...body.messages].reverse().find((m) => m.role === "user")?.content ?? "";
        seenUserMessages.push(lastUser);
        return jsonResp({ choices: [{ message: { content: "收到，已知晓环境变化。" } }] });
      },
    });

    const loop = new RuntimeLoop({
      adapter,
      mind: repo,
      repoDisplay: "test/repo",
      changelogStore: store,
      clock: () => now,
      brainIntervalMs: 0,
    });
    loop.attachBrain(brain);

    await loop.tick();
    now += 2_000;
    await loop.startSyscall("step", { dir: "N" });
    now += 3_000;

    // First turn receives the changelog announcement
    await loop.runTurn("例行检查");
    expect(seenUserMessages[0]).toContain("[环境变更公告]");
    expect(seenUserMessages[0]).toContain("默认穿着初始衣鞋");

    // Second turn does not repeat it (and persisted file remembers it across restart)
    await loop.runTurn("再次检查");
    expect(seenUserMessages[1]).not.toContain("[环境变更公告]");
    const reloaded = new EnvironmentChangelogStore(stateFile);
    expect(reloaded.hasSeen("chg-1")).toBe(true);

    // Generation review receives the 30 s black-box flight trace including the failed syscall
    await loop.reviewGeneration({
      generation: 9,
      cause: "测试结束",
      aliveMs: 120_000,
      gameDays: 1,
      zombieKills: 0,
      telemetry: "t=-2s health=60",
    });
    expect(seenUserMessages[2]).toContain("最后 30 秒的黑盒轨迹");
    expect(seenUserMessages[2]).toContain("FAIL(door locked)");
  });

  test("FlightRecorder deduplicates identical consecutive frames and formats relative timestamps", () => {
    let now = 10_000;
    const rec = new FlightRecorder({ clock: () => now });
    rec.record("frame", "室内安全");
    now += 500;
    rec.record("frame", "室内安全");
    now += 2_500;
    rec.record("reflex", "guard -> flee (too close)");
    now += 1_000;
    rec.record("syscall", "call flee -> FAIL(blocked)");

    expect(rec.size).toBe(3);
    const text = rec.snapshot(30_000, now);
    expect(text).toContain("[-4.0s] [frame] 室内安全");
    expect(text).toContain("[-1.0s] [reflex] guard -> flee (too close)");
    expect(text).toContain("[0.0s] [syscall] call flee -> FAIL(blocked)");
  });
});

describe("MindTaskRunner network retry & delete_module", () => {
  test("retries transient socket disconnect / 503 and lets the background engineer retire a skill", async () => {
    const { repo } = freshMindRepo();
    repo.proposeChange({
      path: "skills/redundant.js",
      code: "export const SKILL_META = { name: 'redundant', description: 'dup', params: {} };\nexport function* run(p, ctx) { return ctx.done('ok'); }\n",
      message: "临时冗余技能",
      reason: "test",
    });

    let attempts = 0;
    let doneResult: unknown = null;
    const runner = new MindTaskRunner({
      mind: repo,
      llm: { baseUrl: "http://mock.local/v1", model: "mock", apiKey: "k" },
      manual: "stub",
      maxRequestRetries: 3,
      retryBaseMs: 0,
      fetchImpl: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("The socket connection was closed unexpectedly.");
        if (attempts === 2) return new Response("upstream down", { status: 503 });
        if (attempts === 3) {
          return jsonResp({
            choices: [{
              message: {
                content: null,
                tool_calls: [{
                  id: "del-1",
                  type: "function",
                  function: {
                    name: "delete_module",
                    arguments: JSON.stringify({
                      path: "skills/redundant.js",
                      commit_message: "清理重复的探索技能",
                      reason: "duplicate",
                    }),
                  },
                }],
              },
            }],
          });
        }
        return jsonResp({ choices: [{ message: { content: "已经清理掉重复技能。" } }] });
      },
      onComplete: (res) => {
        doneResult = res;
      },
    });

    runner.spawn({ goal: "清理重复技能 skills/redundant.js" });
    await runner.whenIdle();

    expect(attempts).toBe(4);
    expect((doneResult as { status: string }).status).toBe("done");
    expect(repo.listFiles()).not.toContain("skills/redundant.js");
  });
});

describe("RuntimeLoop fault toast hygiene & L2 self-repair wake", () => {
  test("adapter failures do not spam false code-error toasts, while real mind module faults wake L2", async () => {
    const { repo } = freshMindRepo();
    let now = 2_000_000;
    let failAdapter = true;

    const adapter: EnvironmentAdapter = {
      name: "stub",
      manual: "stub",
      syscalls: [],
      async raw(): Promise<RawSnapshot> {
        if (failAdapter) throw new Error("/state answered HTTP 409: not_in_game");
        return { t: now, seq: 1, data: { state: { health: 90, nearestZombies: [] } } };
      },
      async invoke(): Promise<SyscallResult> {
        return { ok: true };
      },
    };

    const wakes: string[] = [];
    const brain = new Brain({
      llm: { baseUrl: "http://mock.local/v1", model: "mock", apiKey: "k" },
      manual: "stub",
      tools: { adapter, mind: repo, latestRaw: () => ({ t: now, seq: 1, data: {} }), runSkill: async () => ({ ok: true }) },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ role: string; content: string }> };
        const lastUser = [...body.messages].reverse().find((m) => m.role === "user")?.content ?? "";
        wakes.push(lastUser);
        return jsonResp({ choices: [{ message: { content: "已收到故障，准备修复。" } }] });
      },
    });

    const loop = new RuntimeLoop({
      adapter,
      mind: repo,
      repoDisplay: "test/repo",
      clock: () => now,
      brainIntervalMs: 0,
      maxConsecutiveFaults: 3,
    });
    loop.attachBrain(brain);

    // 4 consecutive adapter failures must NOT emit any "有一处代码反复出错" toast
    for (let i = 0; i < 4; i++) {
      await loop.tick();
      now += 250;
    }
    expect(loop.getState().toasts.some((t) => t.text.includes("代码反复出错"))).toBe(false);
    expect(wakes).toHaveLength(0);

    // A real mind module throwing 3 times rolls back AND wakes L2 with the module path and error
    failAdapter = false;
    repo.proposeChange({
      path: "reflex/motion.js",
      code: "export function step(view, raw, mem) { if (raw && raw.state && raw.state.health === 90) throw new Error('boom_motion'); return { action: null }; }\n",
      message: "测试会抛错的运动反射",
      reason: "test",
    });
    for (let i = 0; i < 3; i++) {
      await loop.tick();
      now += 250;
    }
    await loop.whenBrainIdle();
    expect(wakes.some((w) => w.includes("reflex/motion.js") && w.includes("boom_motion"))).toBe(true);
  });

  test("reviewGeneration cleanly aborts an in-flight wakeL2 turn instead of colliding with pi-agent-core", async () => {
    const { repo } = freshMindRepo();
    let now = 3_000_000;
    let calls = 0;
    const adapter: EnvironmentAdapter = {
      name: "stub",
      manual: "stub",
      syscalls: [],
      async raw(): Promise<RawSnapshot> {
        return { t: now, seq: 1, data: { state: { health: 50, nearestZombies: [] } } };
      },
      async invoke(): Promise<SyscallResult> {
        return { ok: true };
      },
    };

    const brain = new Brain({
      llm: { baseUrl: "http://mock.local/v1", model: "mock", apiKey: "k" },
      manual: "stub",
      tools: { adapter, mind: repo, latestRaw: () => ({ t: now, seq: 1, data: {} }), runSkill: async () => ({ ok: true }) },
      fetchImpl: async (_url, init) => {
        calls += 1;
        if (calls === 1) {
          // Hang until aborted by reviewGeneration
          await new Promise<void>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        return jsonResp({ choices: [{ message: { content: "复盘完成。" } }] });
      },
    });

    const loop = new RuntimeLoop({ adapter, mind: repo, repoDisplay: "test/repo", clock: () => now, brainIntervalMs: 0 });
    loop.attachBrain(brain);
    loop.wakeL2("常规巡检");
    await Bun.sleep(25);

    const review = await loop.reviewGeneration({
      generation: 40,
      cause: "被咬伤（感染）",
      aliveMs: 180_000,
      gameDays: 1,
      zombieKills: 0,
      telemetry: "t=-1s health=10",
    });
    expect(review?.aborted).toBe(false);
    expect(review?.content).toBe("复盘完成。");
    expect(calls).toBe(2);
  });
});
