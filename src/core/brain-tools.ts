/**
 * The tool surface L2 (the writing model) is given. Each tool is a plain JSON-schema function call, so
 * any model loop can drive it: look at raw state, read its own mind, dispatch a background coding task,
 * roll one module back, run a skill, or speak to the environment directly.
 *
 * Writing modules is deliberately not part of the foreground: `spawn_mind_task` hands the goal to the
 * background engineer and returns at once, so the character keeps moving. Only a review turn (or an
 * offline test that asks for it) gets the synchronous `propose_module` back.
 */
import type { EnvironmentAdapter, RawSnapshot } from "./adapter";
import { inspectRaw } from "./inspect-raw";
import type { LifeNotePort } from "./life-note";
import type { MindRepo } from "./mind-repo";

export interface BrainToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** The background runner as the foreground sees it: dispatch a goal, look at the queue. */
export interface MindTaskToolPort {
  spawn(input: { goal: string; files?: string[]; note?: string }): unknown;
  status(): unknown;
}

export interface BrainToolDeps {
  adapter: EnvironmentAdapter;
  mind: MindRepo;
  latestRaw: () => RawSnapshot | null;
  runSkill: (skill: string, params: Record<string, unknown>) => Promise<unknown>;
  /** The runtime's own dispatch: instant primitives run here, long ones are started and watched by the 4 Hz loop. */
  callSyscall?: (name: string, params: Record<string, unknown>) => Promise<unknown>;
  mindTasks?: MindTaskToolPort;
  /** This generation's living note; the foreground reads and rewrites it, never a push/pop stack. */
  lifeNote?: LifeNotePort;
  /** True only for a cross-generation review turn or an offline test; the foreground never writes code itself. */
  allowDirectPropose?: boolean;
  /** Route A scaffolding: when false, foreground directly manages knowledge/*.md and JS code evolution is disabled. */
  allowCodeEvolution?: boolean;
  signal?: AbortSignal;
}

const stringSchema = (description: string): Record<string, unknown> => ({ type: "string", description });
const objectSchema = (description: string): Record<string, unknown> => ({
  type: "object",
  description,
  additionalProperties: true,
});

const PROPOSE_TOOL: BrainToolSpec = {
  name: "propose_module",
  description: "Write or replace one module under lib/, perception/, reflex/ or skills/. Runs every gate, then commits and hot-swaps.",
  parameters: {
    type: "object",
    properties: {
      path: stringSchema("module path, e.g. skills/loot_matching.js"),
      code: stringSchema("the full module source"),
      commit_message: stringSchema("git commit subject"),
      reason: stringSchema("why this change exists, stored in the manifest"),
    },
    required: ["path", "code", "commit_message", "reason"],
  },
};

export const BRAIN_TOOLS: readonly BrainToolSpec[] = [
  {
    name: "inspect_raw",
    description:
      "Drill into raw state ONLY for full container item lists (e.g. containers.containers[0]) or full inventory details (inventory.items). Do NOT query basic fields already inlined every turn in [现场] (state.x, state.y, state.isOutside, state.roomName, state.nearestZombies, state.injuries, state.currentActions, state.isAsleep, doors.doors, sectors).",
    parameters: {
      type: "object",
      properties: { path: stringSchema("dot path with optional [index] or [from..to] segments; empty for top-level keys") },
      required: ["path"],
    },
  },
  {
    name: "read_mind",
    description: "List the soft-layer modules, or read one of them.",
    parameters: {
      type: "object",
      properties: { path: stringSchema("module path such as perception/view.js; omit to list every module") },
    },
  },
  {
    name: "spawn_mind_task",
    description:
      "Hand a coding goal to the background engineer and return at once: it writes or fixes modules while the character keeps acting. One job at a time, three may wait.",
    parameters: {
      type: "object",
      properties: {
        goal: stringSchema("what to change and what effect it must have, in one or two sentences"),
        files: {
          type: "array",
          description: "optional related module paths, e.g. [\"perception/view.js\"]",
          items: { type: "string" },
        },
        note: stringSchema("optional extra evidence or a constraint worth knowing"),
      },
      required: ["goal"],
    },
  },
  {
    name: "mind_task_status",
    description: "Read the background coding queue: what is running, what is waiting, and the recent results.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "revert_module",
    description: "Roll one module back to its previous commit; no other slot or skill is touched.",
    parameters: {
      type: "object",
      properties: {
        path: stringSchema("module path to roll back"),
        reason: stringSchema("why the rollback is needed"),
      },
      required: ["path", "reason"],
    },
  },
  {
    name: "read_note",
    description:
      "Read this life's living note in full: one free-form Markdown page holding the long-term objective, coordinates, route conditions, safe spots and memos. Reading the note is free; read it when you are unsure what earlier you decided.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "write_note",
    description:
      "Replace this life's living note with the complete new Markdown page (not a diff, not a stack push). Keep it useful: objective, coordinates, route conditions, safe spots, supplies, memos. Old stale lines should be rewritten or dropped.",
    parameters: {
      type: "object",
      properties: { content: stringSchema("the complete new Markdown page; this replaces the old one") },
      required: ["content"],
    },
  },
  {
    name: "run_skill",
    description: "Run a coroutine skill from the mind repository.",
    parameters: {
      type: "object",
      properties: {
        skill: stringSchema("skill name, i.e. the file name in skills/ without .js"),
        params: objectSchema("parameters the skill accepts"),
      },
      required: ["skill"],
    },
  },
  {
    name: "call_syscall",
    description:
      "Call one atomic environment primitive directly. Ongoing primitives (walking, stance) answer `started` at once and are watched by the 4 Hz guard; they wake you when they end or are cut short.",
    parameters: {
      type: "object",
      properties: {
        name: stringSchema("syscall name from the adapter's syscall list"),
        params: objectSchema("syscall parameters"),
      },
      required: ["name"],
    },
  },
];

const PROPOSE_KNOWLEDGE_TOOL: BrainToolSpec = {
  name: "propose_module",
  description:
    "Write or update a cross-generation playbook under knowledge/*.md (route A: JS modules are locked; only knowledge/*.md may be updated).",
  parameters: {
    type: "object",
    properties: {
      path: stringSchema("knowledge markdown path, e.g. knowledge/survival_playbook.md"),
      code: stringSchema("the full markdown content"),
      commit_message: stringSchema("git commit subject, in the audience's plain language"),
      reason: stringSchema("why this knowledge update exists, stored in the manifest"),
    },
    required: ["path", "code", "commit_message", "reason"],
  },
};

const DELETE_TOOL: BrainToolSpec = {
  name: "delete_module",
  description: "Retire an obsolete or redundant module under skills/ or lib/. Core perception/reflex slots cannot be deleted.",
  parameters: {
    type: "object",
    properties: {
      path: stringSchema("module path under skills/ or lib/, e.g. skills/old_walk.js"),
      commit_message: stringSchema("git commit subject, in the audience's plain language"),
      reason: stringSchema("why this module is retired"),
    },
    required: ["path", "commit_message", "reason"],
  },
};

const DELETE_KNOWLEDGE_TOOL: BrainToolSpec = {
  name: "delete_module",
  description: "Retire an obsolete playbook under knowledge/*.md (route A: JS modules are locked).",
  parameters: {
    type: "object",
    properties: {
      path: stringSchema("knowledge markdown path, e.g. knowledge/old_notes.md"),
      commit_message: stringSchema("git commit subject, in the audience's plain language"),
      reason: stringSchema("why this knowledge doc is retired"),
    },
    required: ["path", "commit_message", "reason"],
  },
};

const CODE_EVOLUTION_ONLY_TOOLS = new Set(["spawn_mind_task", "mind_task_status", "revert_module"]);

/**
 * The foreground surface:
 * - Default (`allowCodeEvolution = true`): direct write/delete tools are only spliced in for a review turn or offline test.
 * - Route A (`allowCodeEvolution = false`): hides `spawn_mind_task` / `mind_task_status` / `revert_module` and directly exposes
 *   `propose_module` and `delete_module` for synchronous `knowledge/*.md` maintenance.
 */
export function brainToolsFor(allowDirectPropose: boolean, allowCodeEvolution = true): BrainToolSpec[] {
  if (!allowCodeEvolution) {
    const base = BRAIN_TOOLS.filter((tool) => !CODE_EVOLUTION_ONLY_TOOLS.has(tool.name));
    return [...base.slice(0, 2), PROPOSE_KNOWLEDGE_TOOL, DELETE_KNOWLEDGE_TOOL, ...base.slice(2)];
  }
  if (!allowDirectPropose) return [...BRAIN_TOOLS];
  return [...BRAIN_TOOLS.slice(0, 2), PROPOSE_TOOL, DELETE_TOOL, ...BRAIN_TOOLS.slice(2)];
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`tool argument "${key}" must be a non-empty string`);
  }
  return value;
}

function optionalRecord(args: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = args[key];
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`tool argument "${key}" must be an object`);
  }
  return value as Record<string, unknown>;
}

function optionalStringList(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`tool argument "${key}" must be an array of strings`);
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export async function executeBrainTool(
  name: string,
  args: Record<string, unknown>,
  deps: BrainToolDeps,
): Promise<unknown> {
  try {
    switch (name) {
      case "inspect_raw": {
        const snapshot = deps.latestRaw();
        if (snapshot === null) return { ok: false, error: "no raw snapshot has been read yet" };
        return { ok: true, ...inspectRaw(snapshot.data, requireString(args, "path")) };
      }
      case "read_mind": {
        const path = args.path;
        if (path === undefined || path === "") return { ok: true, files: deps.mind.listFiles() };
        return { ok: true, ...deps.mind.inspectPath(requireString(args, "path")) };
      }
      case "read_note": {
        if (deps.lifeNote === undefined) return { ok: false, error: "这一世的活笔记还没有接上" };
        const note = deps.lifeNote.read();
        return { ok: true, revision: note.revision, content: note.content };
      }
      case "write_note": {
        if (deps.lifeNote === undefined) return { ok: false, error: "这一世的活笔记还没有接上" };
        const content = requireString(args, "content");
        const note = deps.lifeNote.write(content);
        return { ok: true, revision: note.revision, chars: note.content.length };
      }
      case "propose_module": {
        const directAllowed = deps.allowDirectPropose === true || deps.allowCodeEvolution === false;
        if (!directAllowed) {
          return {
            ok: false,
            error: "前台不直接写模块：用 spawn_mind_task 把目标派给后台工程师，自己继续让角色行动。",
          };
        }
        const result = deps.mind.proposeChange({
          path: requireString(args, "path"),
          code: requireString(args, "code"),
          message: requireString(args, "commit_message"),
          reason: requireString(args, "reason"),
        });
        return { ok: true, ...result };
      }
      case "spawn_mind_task": {
        if (deps.allowCodeEvolution === false) {
          return { ok: false, error: "code evolution is disabled (route A): only knowledge/*.md may be updated" };
        }
        if (deps.mindTasks === undefined) return { ok: false, error: "后台编码队列还没有接上" };
        return deps.mindTasks.spawn({
          goal: requireString(args, "goal"),
          files: optionalStringList(args, "files"),
          note: typeof args.note === "string" && args.note.trim() !== "" ? args.note.trim() : undefined,
        });
      }
      case "mind_task_status": {
        if (deps.allowCodeEvolution === false) {
          return { ok: false, error: "code evolution is disabled (route A): only knowledge/*.md may be updated" };
        }
        if (deps.mindTasks === undefined) return { ok: false, error: "后台编码队列还没有接上" };
        return { ok: true, ...(deps.mindTasks.status() as Record<string, unknown>) };
      }
      case "revert_module": {
        const result = deps.mind.revertFile(requireString(args, "path"), requireString(args, "reason"));
        return { ok: true, ...result };
      }
      case "delete_module": {
        const directAllowed = deps.allowDirectPropose === true || deps.allowCodeEvolution === false;
        if (!directAllowed) {
          return {
            ok: false,
            error: "前台不直接删模块：用 spawn_mind_task 把清理目标派给后台工程师，自己继续让角色行动。",
          };
        }
        const result = deps.mind.deleteFile(
          requireString(args, "path"),
          requireString(args, "reason"),
          requireString(args, "commit_message"),
        );
        return { ok: true, ...result };
      }
      case "run_skill": {
        return await deps.runSkill(requireString(args, "skill"), optionalRecord(args, "params"));
      }
      case "call_syscall": {
        const syscall = requireString(args, "name");
        const params = optionalRecord(args, "params");
        if (deps.callSyscall !== undefined) return await deps.callSyscall(syscall, params);
        const signal = deps.signal ?? new AbortController().signal;
        return await deps.adapter.invoke(syscall, params, signal);
      }
      default:
        return { ok: false, error: `unknown tool: ${name}` };
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
