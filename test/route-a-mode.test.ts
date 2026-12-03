import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EnvironmentAdapter, HudCommitEvent, RawSnapshot, SyscallResult } from "../src/core/adapter";
import { Brain, buildSystemPrompt } from "../src/core/brain";
import { brainToolsFor } from "../src/core/brain-tools";
import { MindRepo, MindRepoError } from "../src/core/mind-repo";
import { RuntimeLoop } from "../src/core/runtime-loop";
import { PZ_ENVIRONMENT_CHANGELOG } from "../src/adapters/pz/pz-adapter";
import { PZ_WORLD_MANUAL } from "../src/adapters/pz/pz-world-spec";
import { loadConfig, wire } from "../src/main";

const SEED = join(import.meta.dir, "fixtures", "mind-seed");
const temps: string[] = [];

function freshSeedGitDir(prefix = "myelin-route-a-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  cpSync(SEED, dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["add", "--all"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "seed"], { cwd: dir, stdio: "ignore" });
  return dir;
}

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function jsonResp(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

describe("Route A mode (MYELIN_ALLOW_CODE_EVOLUTION=false)", () => {
  test("MindRepo rejects JS propose/delete/revert while allowing knowledge/*.md with real commits and HUD events", () => {
    const dir = freshSeedGitDir();
    // Seed a skill and second commit on perception so revert would otherwise have history
    const mutableRepo = new MindRepo({ dir, autoPush: false });
    mutableRepo.open();
    expect(mutableRepo.codeEvolutionAllowed).toBe(true);
    mutableRepo.proposeChange({
      path: "skills/sample.js",
      code: "export const SKILL_META = { name: 'sample', description: 'demo', params: {} };\nexport function* run(p, ctx) { return ctx.done('ok'); }\n",
      message: "新增示例技能",
      reason: "seed",
    });
    mutableRepo.proposeChange({
      path: "lib/helper.js",
      code: "export function one() { return 1; }\n",
      message: "新增示例库",
      reason: "seed",
    });

    const events: HudCommitEvent[] = [];
    const repo = new MindRepo({
      dir,
      autoPush: false,
      allowCodeEvolution: false,
      onCommit: (ev) => events.push(ev),
    });
    repo.open();
    expect(repo.codeEvolutionAllowed).toBe(false);

    const expectedMsg = /code evolution is disabled \(route A\): only knowledge\/\*\.md may be updated/;
    for (const jsPath of ["lib/helper.js", "perception/view.js", "reflex/guard.js", "skills/sample.js"]) {
      expect(() =>
        repo.proposeChange({
          path: jsPath,
          code: "export function nope() { return 0; }\n",
          message: "尝试改代码",
          reason: "test",
        }),
      ).toThrow(MindRepoError);
      expect(() =>
        repo.proposeChange({
          path: jsPath,
          code: "export function nope() { return 0; }\n",
          message: "尝试改代码",
          reason: "test",
        }),
      ).toThrow(expectedMsg);
      expect(() => repo.deleteFile(jsPath, "test", "尝试删代码")).toThrow(expectedMsg);
      expect(() => repo.revertFile(jsPath, "test")).toThrow(expectedMsg);
    }

    // knowledge/*.md works normally: add -> update -> revert -> delete
    const added = repo.proposeChange({
      path: "knowledge/playbook.md",
      code: "# 生存手册\n- 步行优先，不要在街上狂奔。\n",
      message: "记下步行避险心得",
      reason: "first entry",
    });
    expect(added.kind).toBe("add");
    expect(repo.listFiles()).toContain("knowledge/playbook.md");
    expect(repo.inspectPath("knowledge/playbook.md").code).toContain("步行优先");

    const updated = repo.proposeChange({
      path: "knowledge/playbook.md",
      code: "# 生存手册\n- 出门前检查门外僵尸数量。\n",
      message: "补充出门查门外心得",
      reason: "second entry",
    });
    expect(updated.kind).toBe("update");
    expect(repo.inspectPath("knowledge/playbook.md").code).toContain("门外僵尸");

    const reverted = repo.revertFile("knowledge/playbook.md", "回退上一版攻略");
    expect(reverted.kind).toBe("revert");
    expect(repo.inspectPath("knowledge/playbook.md").code).toContain("步行优先");

    const deleted = repo.deleteFile("knowledge/playbook.md", "归档旧攻略", "清理旧攻略文档");
    expect(deleted.kind).toBe("delete");
    expect(existsSync(join(dir, "knowledge/playbook.md"))).toBe(false);
    expect(events.map((e) => e.kind)).toEqual(["add", "update", "revert", "delete"]);
  });

  test("Brain hides code-evolution tools, exposes direct propose_module/delete_module for knowledge/*.md, and rejects JS paths", async () => {
    const dir = freshSeedGitDir();
    const repo = new MindRepo({ dir, autoPush: false, allowCodeEvolution: false });
    repo.open();

    const tools = brainToolsFor(false, false).map((t) => t.name);
    expect(tools).not.toContain("spawn_mind_task");
    expect(tools).not.toContain("mind_task_status");
    expect(tools).not.toContain("revert_module");
    expect(tools).toContain("propose_module");
    expect(tools).toContain("delete_module");

    const prompt = buildSystemPrompt("《桩世界手册》", false);
    expect(prompt).toContain("路线 A");
    expect(prompt).toContain("skills/*");
    expect(prompt).toContain("knowledge/*.md");
    expect(prompt).toContain("life-note.md");
    expect(prompt).not.toContain("spawn_mind_task");

    const adapter: EnvironmentAdapter = {
      name: "stub",
      manual: "《桩世界手册》",
      syscalls: [],
      async raw(): Promise<RawSnapshot> {
        return { t: 1, seq: 1, data: { state: { health: 100 } } };
      },
      async invoke(): Promise<SyscallResult> {
        return { ok: true };
      },
    };

    const seenTools: string[][] = [];
    const seenToolResults: Array<{ id: string; content: string }> = [];
    let call = 0;
    const brain = new Brain({
      llm: { baseUrl: "http://mock.local/v1", model: "mock", apiKey: "k" },
      manual: "《桩世界手册》",
      allowCodeEvolution: false,
      tools: {
        adapter,
        mind: repo,
        latestRaw: () => ({ t: 1, seq: 1, data: { state: { health: 100 } } }),
        runSkill: async () => ({ ok: true }),
      },
      fetchImpl: async (_url, init) => {
        call += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages: Array<{ role: string; tool_call_id?: string; content: string }>;
          tools: Array<{ function: { name: string } }>;
        };
        seenTools.push(body.tools.map((t) => t.function.name));
        if (call === 1) {
          return jsonResp({
            choices: [{
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "write-doc",
                    type: "function",
                    function: {
                      name: "propose_module",
                      arguments: JSON.stringify({
                        path: "knowledge/lessons.md",
                        code: "# 教训\n- 入夜前必须进安全屋。\n",
                        commit_message: "记下入夜前找安全屋的教训",
                        reason: "survival lesson",
                      }),
                    },
                  },
                  {
                    id: "write-js",
                    type: "function",
                    function: {
                      name: "propose_module",
                      arguments: JSON.stringify({
                        path: "skills/illegal.js",
                        code: "export const SKILL_META = { name: 'illegal', description: 'x', params: {} };\nexport function* run(p, ctx) { return ctx.done('x'); }\n",
                        commit_message: "尝试写技能",
                        reason: "should fail",
                      }),
                    },
                  },
                ],
              },
            }],
          });
        }
        for (const msg of body.messages) {
          if (msg.role === "tool" && msg.tool_call_id) {
            seenToolResults.push({ id: msg.tool_call_id, content: msg.content });
          }
        }
        return jsonResp({ choices: [{ message: { content: "攻略已更新，继续执行策略。" } }] });
      },
    });

    const res = await brain.runOnce({ trigger: "复盘总结", situation: "室内安全" });
    expect(res.content).toBe("攻略已更新，继续执行策略。");
    expect(seenTools[0]).not.toContain("spawn_mind_task");
    expect(seenTools[0]).not.toContain("mind_task_status");
    expect(seenTools[0]).not.toContain("revert_module");
    expect(seenTools[0]).toContain("propose_module");
    expect(seenTools[0]).toContain("delete_module");

    expect(repo.inspectPath("knowledge/lessons.md").code).toContain("入夜前必须进安全屋");
    expect(existsSync(join(dir, "skills/illegal.js"))).toBe(false);

    const docRes = seenToolResults.find((r) => r.id === "write-doc");
    const jsRes = seenToolResults.find((r) => r.id === "write-js");
    expect(docRes?.content).toContain('"ok":true');
    expect(jsRes?.content).toContain('"ok":false');
    expect(jsRes?.content).toContain("only knowledge/*.md may be updated");
  });

  test("RuntimeLoop.reviewGeneration guides L2 to update knowledge/*.md in route A", async () => {
    const dir = freshSeedGitDir();
    const repo = new MindRepo({ dir, autoPush: false, allowCodeEvolution: false });
    repo.open();

    const adapter: EnvironmentAdapter = {
      name: "stub",
      manual: "stub",
      syscalls: [],
      async raw(): Promise<RawSnapshot> {
        return { t: 1000, seq: 1, data: { state: { health: 0 } } };
      },
      async invoke(): Promise<SyscallResult> {
        return { ok: true };
      },
    };

    const prompts: string[] = [];
    const brain = new Brain({
      llm: { baseUrl: "http://mock.local/v1", model: "mock", apiKey: "k" },
      manual: "stub",
      allowCodeEvolution: false,
      tools: {
        adapter,
        mind: repo,
        latestRaw: () => ({ t: 1000, seq: 1, data: {} }),
        runSkill: async () => ({ ok: true }),
      },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ role: string; content: string }> };
        prompts.push([...body.messages].reverse().find((m) => m.role === "user")?.content ?? "");
        return jsonResp({ choices: [{ message: { content: "已记录本世教训。" } }] });
      },
    });

    const loop = new RuntimeLoop({ adapter, mind: repo, repoDisplay: "test/repo", brainIntervalMs: 0 });
    loop.attachBrain(brain);
    await loop.reviewGeneration({
      generation: 75,
      cause: "被咬伤（感染）",
      aliveMs: 240_000,
      gameDays: 1,
      zombieKills: 2,
      telemetry: "t=-2s health=20",
    });

    expect(prompts[0]).toContain("路线 A");
    expect(prompts[0]).toContain("knowledge/*.md");
    expect(prompts[0]).not.toContain("退役多余/过时的技能和无用库");
  });

  test("loadConfig & wire respect MYELIN_ALLOW_CODE_EVOLUTION=false and omit MindTaskRunner", () => {
    const defaultCfg = loadConfig({ MYELIN_ALLOW_CODE_EVOLUTION: "" });
    expect(defaultCfg.allowCodeEvolution).toBe(true);

    const dir = freshSeedGitDir();
    const dataDir = mkdtempSync(join(tmpdir(), "myelin-route-a-data-"));
    temps.push(dataDir);
    const routeACfg = loadConfig({
      MYELIN_ALLOW_CODE_EVOLUTION: "false",
      MYELIN_MIND_REPO: dir,
      MYELIN_DATA_DIR: dataDir,
      MYELIN_PORT: "0",
    });
    expect(routeACfg.allowCodeEvolution).toBe(false);

    const wiring = wire(routeACfg);
    expect(wiring.mindTasks).toBeNull();
    expect(wiring.mind.codeEvolutionAllowed).toBe(false);
  });

  test("PZ world manual and changelog document buildingRooms[] and Bridge 0.7.9 route A entry", () => {
    expect(PZ_WORLD_MANUAL).toContain("buildingRooms[]");
    const entry = PZ_ENVIRONMENT_CHANGELOG.find((c) => c.id === "pz-route-a-079-2026-12-03");
    expect(entry).toBeDefined();
    expect(entry?.summary).toContain("0.7.9");
    expect(entry?.summary).toContain("state.buildingRooms");
    expect(entry?.summary).toContain("路线 A");
  });
});
