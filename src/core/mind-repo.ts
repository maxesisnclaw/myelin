/**
 * The soft layer is a git repository, not a pile of files in memory. Every accepted change is a real
 * commit with a real sha, so the mind has a history it can read, a diff it can be shown, and a
 * per-module rollback that never touches a sibling module.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { HudCommitEvent } from "./adapter";
import {
  assertSandboxLoads,
  checkModuleStatic,
  moduleKindOf,
  type MindFile,
  type MindSandbox,
} from "./sandbox";

const MIND_AUTHOR = { name: "myelin-mind", email: "claw@maxng.cc" };
const MANIFEST_PATH = "manifest.json";
const MODULE_DIRECTORIES = ["lib", "perception", "reflex", "skills"] as const;
const KNOWLEDGE_DIR = "knowledge";

function isKnowledgePath(path: string): boolean {
  return /^knowledge\/[A-Za-z0-9_.-]+\.md$/.test(path) && !path.includes("..");
}

export class MindRepoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MindRepoError";
  }
}

export interface MindModuleRecord {
  version: number;
  revertCount: number;
  summary: string;
}

export interface MindManifest {
  schema: number;
  modules: Record<string, MindModuleRecord>;
}

export interface MindTree {
  files: MindFile[];
  manifest: MindManifest;
}

export interface ProposeChangeInput {
  path: string;
  code: string;
  message: string;
  reason: string;
  author?: { name: string; email: string };
}

export interface CommitRecord {
  sha: string;
  shortSha: string;
  message: string;
  files: string[];
  at: number;
}

export interface ProposeResult {
  sha: string;
  shortSha: string;
  message: string;
  files: string[];
  kind: HudCommitEvent["kind"];
}

export interface MindRepoOptions {
  dir: string;
  autoPush?: boolean;
  deployKeyPath?: string;
  branch?: string;
  /** Route A scaffolding: when false, only knowledge/*.md may be proposed, deleted, or reverted. Defaults to true. */
  allowCodeEvolution?: boolean;
  log?: (line: string) => void;
  onCommit?: (event: HudCommitEvent) => void;
  /** Full-load gate. Defaults to a sandbox smoke run over every module. */
  validate?: (files: MindFile[]) => MindSandbox;
}

function emptyManifest(): MindManifest {
  return { schema: 1, modules: {} };
}

function normalizeModulePath(rawPath: string): string {
  const path = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (path.startsWith("/") || path.includes("..")) {
    throw new MindRepoError(`module path must stay inside the mind repository: ${rawPath}`);
  }
  if (moduleKindOf(path) === null && !isKnowledgePath(path)) {
    throw new MindRepoError(`module path is outside lib/, perception/, reflex/, skills/ or knowledge/*.md: ${rawPath}`);
  }
  return path;
}

function truncate(text: string, limit: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= limit ? single : `${single.slice(0, limit - 1)}…`;
}

export class MindRepo {
  readonly dir: string;
  private readonly options: MindRepoOptions;
  private readonly branch: string;
  private readonly allowCodeEvolution: boolean;
  private readonly commitListeners = new Set<(event: HudCommitEvent) => void>();
  private currentSandbox: MindSandbox | null = null;

  constructor(options: MindRepoOptions) {
    this.dir = resolve(options.dir);
    this.options = options;
    this.branch = options.branch ?? "main";
    this.allowCodeEvolution = options.allowCodeEvolution !== false;
  }

  get codeEvolutionAllowed(): boolean {
    return this.allowCodeEvolution;
  }

  get sandbox(): MindSandbox {
    if (this.currentSandbox === null) throw new MindRepoError("the mind sandbox is not loaded; call open() first");
    return this.currentSandbox;
  }

  open(): MindSandbox {
    const tree = this.readTree();
    return this.reload(tree.files);
  }

  /** Subscribe to every accepted commit (a proposal, a rollback). Returns the unsubscribe function. */
  onCommit(listener: (event: HudCommitEvent) => void): () => void {
    this.commitListeners.add(listener);
    return () => {
      this.commitListeners.delete(listener);
    };
  }

  reload(files?: readonly MindFile[]): MindSandbox {
    const target = files === undefined ? this.readTree().files : [...files];
    const validate = this.options.validate ?? ((candidate: MindFile[]) => assertSandboxLoads(candidate));
    this.currentSandbox = validate(target);
    return this.currentSandbox;
  }

  readTree(): MindTree {
    const files: MindFile[] = [];
    for (const directory of MODULE_DIRECTORIES) {
      const absolute = join(this.dir, directory);
      if (!existsSync(absolute)) continue;
      for (const entry of readdirSync(absolute, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
        const path = `${directory}/${entry.name}`;
        files.push({ path, code: readFileSync(join(absolute, entry.name), "utf8") });
      }
    }
    files.sort((left, right) => left.path.localeCompare(right.path));
    return { files, manifest: this.readManifest() };
  }

  listFiles(): string[] {
    const jsFiles = this.readTree().files.map((file) => file.path);
    const docs: string[] = [];
    const knowledgeDir = join(this.dir, KNOWLEDGE_DIR);
    if (existsSync(knowledgeDir)) {
      for (const entry of readdirSync(knowledgeDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        docs.push(`${KNOWLEDGE_DIR}/${entry.name}`);
      }
    }
    docs.sort((left, right) => left.localeCompare(right));
    return [...jsFiles, ...docs].sort((left, right) => left.localeCompare(right));
  }

  inspectPath(relPath: string): { path: string; code: string; manifest: MindModuleRecord | null } {
    const path = normalizeModulePath(relPath);
    const absolute = join(this.dir, path);
    if (!existsSync(absolute)) throw new MindRepoError(`no such module: ${path}`);
    const manifest = this.readManifest();
    return { path, code: readFileSync(absolute, "utf8"), manifest: manifest.modules[path] ?? null };
  }

  proposeChange(input: ProposeChangeInput): ProposeResult {
    const path = normalizeModulePath(input.path);
    const isDoc = isKnowledgePath(path);
    if (!this.allowCodeEvolution && !isDoc) {
      throw new MindRepoError("code evolution is disabled (route A): only knowledge/*.md may be updated");
    }
    const tree = this.readTree();
    let existed: boolean;
    let validated: MindSandbox | null = null;

    if (isDoc) {
      if (input.code.trim().length === 0) {
        throw new MindRepoError(`knowledge doc ${path} must not be empty`);
      }
      existed = existsSync(join(this.dir, path));
    } else {
      const kind = moduleKindOf(path)!;
      const verdict = checkModuleStatic(input.code, kind);
      if (!verdict.ok) throw new MindRepoError(`static gate refused ${path}: ${verdict.reasons.join("; ")}`);

      existed = tree.files.some((file) => file.path === path);
      const files = tree.files.filter((file) => file.path !== path);
      files.push({ path, code: input.code });
      files.sort((left, right) => left.path.localeCompare(right.path));

      validated = this.validateOrThrow(files, path);
    }

    mkdirSync(dirname(join(this.dir, path)), { recursive: true });
    writeFileSync(join(this.dir, path), input.code, "utf8");

    const manifest = tree.manifest;
    const previous = manifest.modules[path];
    manifest.modules[path] = {
      version: (previous?.version ?? 0) + 1,
      revertCount: previous?.revertCount ?? 0,
      summary: truncate(input.reason, 160),
    };
    this.writeManifest(manifest);

    const message = truncate(input.message || `${existed ? "update" : "add"}: ${path}`, 200);
    this.git(["add", "--all"]);
    this.commit(message);

    const sha = this.git(["rev-parse", "HEAD"]);
    const shortSha = this.git(["rev-parse", "--short", "HEAD"]);
    const author = input.author ?? MIND_AUTHOR;

    if (validated !== null) this.currentSandbox = validated;
    this.pushInBackground(author);

    const event: HudCommitEvent = {
      sha,
      shortSha,
      message,
      files: [path, MANIFEST_PATH],
      kind: existed ? "update" : "add",
      at: Date.now(),
    };
    this.publish(event);
    return { sha, shortSha, message, files: event.files, kind: event.kind };
  }

  revertFile(relPath: string, reason: string): ProposeResult {
    const path = normalizeModulePath(relPath);
    if (!this.allowCodeEvolution && !isKnowledgePath(path)) {
      throw new MindRepoError("code evolution is disabled (route A): only knowledge/*.md may be updated");
    }
    const history = this.git(["log", "--format=%H", "--", path])
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (history.length < 2) {
      throw new MindRepoError(`${path} has no earlier version to revert to (${history.length} commit(s) touch it)`);
    }
    const previous = history[1]!;
    const existsInPrevious = this.gitResult(["cat-file", "-e", `${previous}:${path}`]).status === 0;
    if (existsInPrevious) {
      this.git(["checkout", previous, "--", path]);
    } else {
      this.git(["rm", "--cached", "--ignore-unmatch", "--", path]);
      rmSync(join(this.dir, path), { force: true });
    }

    const tree = this.readTree();
    const manifest = tree.manifest;
    const record = manifest.modules[path];
    manifest.modules[path] = {
      version: (record?.version ?? 0) + 1,
      revertCount: (record?.revertCount ?? 0) + 1,
      summary: truncate(reason, 160),
    };
    this.writeManifest(manifest);

    const message = `revert(${path}): ${truncate(reason, 160)}`;
    this.git(["add", "--all"]);
    this.commit(message);

    if (!isKnowledgePath(path)) {
      const validated = this.validateOrThrow(tree.files, path);
      this.currentSandbox = validated;
    }
    const sha = this.git(["rev-parse", "HEAD"]);
    const shortSha = this.git(["rev-parse", "--short", "HEAD"]);
    this.pushInBackground(MIND_AUTHOR);

    const event: HudCommitEvent = {
      sha,
      shortSha,
      message,
      files: [path, MANIFEST_PATH],
      kind: "revert",
      at: Date.now(),
    };
    this.publish(event);
    return { sha, shortSha, message, files: event.files, kind: "revert" };
  }

  /**
   * Retire a redundant or obsolete skill/helper module. Core slots (`perception/*`, `reflex/*`) cannot be deleted.
   * Validates the remaining repository in the sandbox before touching disk so broken lib references are refused.
   */
  deleteFile(relPath: string, reason: string, message?: string): ProposeResult {
    const path = normalizeModulePath(relPath);
    const isDoc = isKnowledgePath(path);
    if (!this.allowCodeEvolution && !isDoc) {
      throw new MindRepoError("code evolution is disabled (route A): only knowledge/*.md may be updated");
    }
    const kind = moduleKindOf(path);
    if (!isDoc && kind !== "skill" && kind !== "lib") {
      throw new MindRepoError(`cannot delete core module ${path}: only skills/*.js, lib/*.js and knowledge/*.md may be retired`);
    }
    const absolute = join(this.dir, path);
    if (!existsSync(absolute)) {
      throw new MindRepoError(`no such module to delete: ${path}`);
    }

    const tree = this.readTree();
    let validated: MindSandbox | null = null;
    if (!isDoc) {
      const remaining = tree.files.filter((file) => file.path !== path);
      validated = this.validateOrThrow(remaining, path);
    }

    rmSync(absolute, { force: true });
    const manifest = tree.manifest;
    delete manifest.modules[path];
    this.writeManifest(manifest);

    const commitMessage = truncate(message || `retire(${path}): ${reason}`, 200);
    this.git(["add", "--all"]);
    this.commit(commitMessage);

    const sha = this.git(["rev-parse", "HEAD"]);
    const shortSha = this.git(["rev-parse", "--short", "HEAD"]);
    if (validated !== null) this.currentSandbox = validated;
    this.pushInBackground(MIND_AUTHOR);

    const event: HudCommitEvent = {
      sha,
      shortSha,
      message: commitMessage,
      files: [path, MANIFEST_PATH],
      kind: "delete",
      at: Date.now(),
    };
    this.publish(event);
    return { sha, shortSha, message: commitMessage, files: event.files, kind: "delete" };
  }

  recentCommits(limit = 10): CommitRecord[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new MindRepoError(`recentCommits limit must be an integer between 1 and 100, got ${limit}`);
    }
    const raw = this.git([
      "log",
      "-n",
      String(limit),
      "--name-only",
      "--pretty=format:__C__%H%x1f%h%x1f%ct%x1f%s",
    ]);
    const commits: CommitRecord[] = [];
    let current: CommitRecord | null = null;
    for (const line of raw.split("\n")) {
      if (line.startsWith("__C__")) {
        const [sha, shortSha, at, message] = line.slice("__C__".length).split("\x1f");
        if (sha === undefined || shortSha === undefined || at === undefined) continue;
        current = { sha, shortSha, message: message ?? "", files: [], at: Number(at) * 1000 };
        commits.push(current);
        continue;
      }
      const file = line.trim();
      if (file.length > 0 && current !== null) current.files.push(file);
    }
    return commits;
  }

  private validateOrThrow(files: MindFile[], path: string): MindSandbox {
    try {
      const validate = this.options.validate ?? ((candidate: MindFile[]) => assertSandboxLoads(candidate));
      return validate(files);
    } catch (error) {
      throw new MindRepoError(
        `sandbox gate refused ${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private publish(event: HudCommitEvent): void {
    this.options.onCommit?.(event);
    for (const listener of this.commitListeners) listener(event);
  }

  private readManifest(): MindManifest {
    const absolute = join(this.dir, MANIFEST_PATH);
    if (!existsSync(absolute)) return emptyManifest();
    const parsed: unknown = JSON.parse(readFileSync(absolute, "utf8"));
    if (typeof parsed !== "object" || parsed === null || !("modules" in parsed)) {
      throw new MindRepoError("manifest.json is not a mind manifest");
    }
    const manifest = parsed as MindManifest;
    return { schema: manifest.schema ?? 1, modules: manifest.modules ?? {} };
  }

  private writeManifest(manifest: MindManifest): void {
    writeFileSync(join(this.dir, MANIFEST_PATH), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }

  private commit(message: string): void {
    this.git([
      "-c",
      `user.name=${MIND_AUTHOR.name}`,
      "-c",
      `user.email=${MIND_AUTHOR.email}`,
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      message,
    ]);
  }

  private gitResult(args: string[]): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync("git", args, { cwd: this.dir, encoding: "utf8", windowsHide: true });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }

  private git(args: string[]): string {
    const result = this.gitResult(args);
    if (result.status !== 0) {
      throw new MindRepoError(`git ${args.join(" ")} failed in ${relative(process.cwd(), this.dir)}: ${(result.stderr || result.stdout).trim()}`);
    }
    return result.stdout.trimEnd();
  }

  private pushInBackground(author: { name: string; email: string }): void {
    if (this.options.autoPush !== true) return;
    const environment: NodeJS.ProcessEnv = { ...process.env };
    if (this.options.deployKeyPath !== undefined) {
      const key = this.options.deployKeyPath.replace(/\\/g, "/");
      environment.GIT_SSH_COMMAND = `ssh -i ${key} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`;
    }
    environment.GIT_AUTHOR_NAME = author.name;
    environment.GIT_AUTHOR_EMAIL = author.email;
    const child = spawn("git", ["push", "origin", this.branch], {
      cwd: this.dir,
      env: environment,
      windowsHide: true,
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => this.log(`push failed to start: ${error.message}`));
    child.on("close", (code) => {
      if (code === 0) this.log(`push: ${this.branch} -> origin ok`);
      else this.log(`push failed (exit ${code}): ${stderr.trim()}`);
    });
  }

  private log(line: string): void {
    this.options.log?.(line);
  }
}
