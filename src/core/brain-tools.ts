/**
 * The tool surface L2 (the writing model) is given. Each tool is a plain JSON-schema function call, so
 * any model loop can drive it: look at raw state, read its own mind, propose a module, roll one back,
 * run a skill, or speak to the environment directly.
 */
import type { EnvironmentAdapter, RawSnapshot } from "./adapter";
import { inspectRaw } from "./inspect-raw";
import type { MindRepo } from "./mind-repo";

export interface BrainToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface BrainToolDeps {
  adapter: EnvironmentAdapter;
  mind: MindRepo;
  latestRaw: () => RawSnapshot | null;
  runSkill: (skill: string, params: Record<string, unknown>) => Promise<unknown>;
  signal?: AbortSignal;
}

const stringSchema = (description: string): Record<string, unknown> => ({ type: "string", description });
const objectSchema = (description: string): Record<string, unknown> => ({
  type: "object",
  description,
  additionalProperties: true,
});

export const BRAIN_TOOLS: readonly BrainToolSpec[] = [
  {
    name: "inspect_raw",
    description: "Drill into the raw state by dot path and array index, e.g. body.injuries, inventory.items[0..5].",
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
    description: "Call one atomic environment primitive directly, for exploration or a one-off action.",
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
      case "propose_module": {
        const result = deps.mind.proposeChange({
          path: requireString(args, "path"),
          code: requireString(args, "code"),
          message: requireString(args, "commit_message"),
          reason: requireString(args, "reason"),
        });
        return { ok: true, ...result };
      }
      case "revert_module": {
        const result = deps.mind.revertFile(requireString(args, "path"), requireString(args, "reason"));
        return { ok: true, ...result };
      }
      case "run_skill": {
        return await deps.runSkill(requireString(args, "skill"), optionalRecord(args, "params"));
      }
      case "call_syscall": {
        const signal = deps.signal ?? new AbortController().signal;
        return await deps.adapter.invoke(requireString(args, "name"), optionalRecord(args, "params"), signal);
      }
      default:
        return { ok: false, error: `unknown tool: ${name}` };
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
