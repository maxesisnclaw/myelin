/**
 * Read-only live check against a running bridge.
 *
 * This script calls `adapter.raw()` and nothing else that touches the game: no syscall, no movement,
 * no attack. It then runs the real soft layer (perception + every reflex) over the snapshot and prints
 * the timing, so the kernel is proven against live data without disturbing the character on stream.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { PzAdapter } from "../src/adapters/pz/pz-adapter";
import { inspectRaw } from "../src/core/inspect-raw";
import { loadMindSandbox, type MindFile } from "../src/core/sandbox";

const MODULE_DIRECTORIES = ["lib", "perception", "reflex", "skills"] as const;

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  return process.argv[index + 1];
}

function readMind(directory: string): MindFile[] {
  const files: MindFile[] = [];
  for (const folder of MODULE_DIRECTORIES) {
    for (const entry of readdirSync(join(directory, folder), { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
      files.push({ path: `${folder}/${entry.name}`, code: readFileSync(join(directory, folder, entry.name), "utf8") });
    }
  }
  return files;
}

function generationOf(path: string | undefined): number | null {
  if (path === undefined) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { generation?: unknown };
    return typeof parsed.generation === "number" ? parsed.generation : null;
  } catch (error) {
    return null;
  }
}

function milliseconds(start: number): string {
  return `${(performance.now() - start).toFixed(2)} ms`;
}

async function main(): Promise<void> {
  const mindDirectory = resolve(option("--mind") ?? process.env.MYELIN_MIND_DIR ?? resolve(import.meta.dirname, "../../myelin-pz-mind"));
  const generation = generationOf(option("--gen-file") ?? process.env.MYELIN_GEN_FILE);

  const adapter = new PzAdapter();
  const files = readMind(mindDirectory);
  const sandbox = loadMindSandbox(files);

  const readStarted = performance.now();
  const snapshot = await adapter.raw();
  const readTime = milliseconds(readStarted);

  const perceptionStarted = performance.now();
  const view = sandbox.runPerception(snapshot.data) as { summaryText?: unknown; signals?: unknown };
  const perceptionTime = milliseconds(perceptionStarted);

  const reflexes: Record<string, string> = {};
  const decisions: Record<string, unknown> = {};
  for (const slot of ["guard", "tactics", "motion", "idle"]) {
    const started = performance.now();
    decisions[slot] = sandbox.runReflex(slot, view, snapshot.data, {});
    reflexes[slot] = milliseconds(started);
  }

  const injuries = inspectRaw(snapshot.data, "state.injuries");
  const pocket = inspectRaw(snapshot.data, "control.pocket.zombies");
  const items = inspectRaw(snapshot.data, "inventory.items[0..4]");

  const state = snapshot.data.state as Record<string, unknown>;
  const control = snapshot.data.control as Record<string, unknown>;
  const armed = control.armed === true;
  const alive = state.playerDead !== true;

  console.log("bridge          ", adapter.name, "seq", snapshot.seq);
  console.log("read            ", readTime, "(7 endpoints)");
  console.log("perception      ", perceptionTime);
  for (const slot of Object.keys(reflexes)) console.log(`reflex ${slot.padEnd(9)}`, reflexes[slot], JSON.stringify(decisions[slot]));
  console.log("gen             ", generation === null ? "(not given)" : generation);
  console.log("identity        ", state.name, alive ? "alive" : "dead", `hp ${state.bodyHealth}%`, `armed ${armed}`);
  console.log("summary         ", view.summaryText);
  console.log("inspect injuries", injuries.found ? `${injuries.length ?? 0} entries` : injuries.error);
  console.log("inspect pocket  ", pocket.found ? `${pocket.length ?? 0} zombies` : pocket.error);
  console.log("inspect items   ", items.found ? `${items.length ?? 0} carried items` : items.error);

  if (snapshot.data.state === undefined) throw new Error("raw snapshot has no state");
  if (typeof view.summaryText !== "string" || view.summaryText.length === 0) throw new Error("perception produced no summary");
  if (!alive) throw new Error("the character is dead; live check is not meaningful");
}

await main();
