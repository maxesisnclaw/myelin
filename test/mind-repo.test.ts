import { beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { MindRepo, MindRepoError } from "../src/core/mind-repo";

// The seed is pinned here, not read from `../../myelin-pz-mind`: the live mind is written by the running agent,
// so a test that read it would fail the moment the agent learned its next skill.
const seedDirectory = resolve(import.meta.dir, "fixtures/mind-seed");
const workRoot = join(import.meta.dir, ".tmp");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function stageSeed(): string {
  mkdirSync(workRoot, { recursive: true });
  const target = join(workRoot, `mind-${Date.now()}-${Math.round(Math.random() * 1_000_000)}`);
  cpSync(seedDirectory, target, { recursive: true, filter: (source) => basename(source) !== ".git" });
  rmSync(join(target, ".git"), { recursive: true, force: true });
  git(target, ["init", "-b", "main"]);
  git(target, ["config", "core.autocrlf", "false"]);
  git(target, ["add", "--all"]);
  git(target, [
    "-c",
    "user.name=myelin-mind",
    "-c",
    "user.email=claw@maxng.cc",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "initial seed",
  ]);
  return target;
}

const probeSkill =
  "export const SKILL_META = { name: \"probe\", description: \"a probe\", params: {} };\n" +
  "export function* run(params, ctx) {\n" +
  "  yield ctx.emit(\"probe\", \"info\");\n" +
  "  return ctx.done(\"ok\");\n" +
  "}\n";

describe("MindRepo", () => {
  let directory = "";
  let repo: MindRepo;

  beforeAll(() => {
    directory = stageSeed();
    repo = new MindRepo({ dir: directory });
    repo.open();
  });

  test("loads the seed repository and projects a raw state", () => {
    expect(repo.listFiles()).toHaveLength(8);
    expect(repo.sandbox.skillNames()).toEqual(["loot_matching", "treat_wounds"]);

    const raw = {
      state: {
        name: "Tester",
        bodyHealth: 88,
        injuries: [{ part: "Hand_L", bleeding: true, bandaged: false, bleedingTime: 2.5 }],
        nearestZombies: [{ distance: 3.5, knockedDown: false }],
        equippedWeapon: { name: "Crowbar", condition: 5, conditionMax: 10 },
      },
    };
    const view = repo.sandbox.runPerception(raw) as { summaryText: string; signals: { wounds: unknown[] } };
    expect(view.summaryText).toContain("Tester");
    expect(view.summaryText).toContain("流血");
    expect(view.signals.wounds).toHaveLength(1);
  });

  test("accepts a new skill as a real commit and updates the manifest", () => {
    const result = repo.proposeChange({
      path: "skills/probe.js",
      code: probeSkill,
      message: "add probe skill",
      reason: "exercise the propose path",
    });

    expect(result.kind).toBe("add");
    expect(result.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(result.shortSha.length).toBeGreaterThan(4);
    expect(existsSync(join(directory, "skills/probe.js"))).toBe(true);

    const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as {
      modules: Record<string, { version: number }>;
    };
    expect(manifest.modules["skills/probe.js"]?.version).toBe(1);
    expect(repo.recentCommits(1)[0]?.sha).toBe(result.sha);
    expect(repo.sandbox.skillNames()).toContain("probe");
  });

  test("a gate failure writes nothing and leaves the worktree clean", () => {
    const guardPath = join(directory, "reflex/guard.js");
    const before = readFileSync(guardPath, "utf8");

    expect(() =>
      repo.proposeChange({
        path: "reflex/guard.js",
        code: "export function step(view, raw, mem) {\n  return process.pid;\n}\n",
        message: "should not land",
        reason: "gate check",
      }),
    ).toThrow(MindRepoError);

    expect(readFileSync(guardPath, "utf8")).toBe(before);
    expect(git(directory, ["status", "--porcelain"]).trim()).toBe("");
    expect(repo.recentCommits(1)[0]?.message).not.toBe("should not land");
  });

  test("reverts one module to its previous commit without touching the others", () => {
    const viewPath = join(directory, "perception/view.js");
    const guardPath = join(directory, "reflex/guard.js");
    const original = readFileSync(viewPath, "utf8");
    const guardBefore = readFileSync(guardPath, "utf8");
    const tweaked = original.replace("生命 ", "HP ");

    repo.proposeChange({
      path: "perception/view.js",
      code: tweaked,
      message: "tweak summary text",
      reason: "exercise update",
    });
    expect(readFileSync(viewPath, "utf8")).toBe(tweaked);

    const reverted = repo.revertFile("perception/view.js", "the tweak was wrong");
    expect(reverted.kind).toBe("revert");
    expect(readFileSync(viewPath, "utf8")).toBe(original);
    expect(readFileSync(guardPath, "utf8")).toBe(guardBefore);

    const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as {
      modules: Record<string, { version: number; revertCount: number }>;
    };
    expect(manifest.modules["perception/view.js"]?.revertCount).toBe(1);
    expect(manifest.modules["perception/view.js"]?.version).toBe(3);
  });

  test("refuses to revert a module with no earlier version", () => {
    expect(() => repo.revertFile("lib/geo.js", "nothing to go back to")).toThrow(/no earlier version/);
  });

  test("recentCommits reports history newest first with touched files", () => {
    const commits = repo.recentCommits(10);
    expect(commits.length).toBeGreaterThanOrEqual(4);
    expect(commits[0]?.files).toContain("manifest.json");
    expect(commits[0]?.at).toBeGreaterThan(0);
    for (const commit of commits) expect(commit.sha).toMatch(/^[0-9a-f]{40}$/);
  });
});
