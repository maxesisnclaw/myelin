/**
 * The CLI entry point. One process: environment adapter → mind repository → fast loop → thinking loop →
 * stream shell. Everything it needs comes from `MYELIN_*` environment variables (or a `.env` file next to
 * this package); nothing on the machine is modified by starting it, and it never touches another process.
 *
 *   bun run src/main.ts            start for real (adapter, loop, HUD)
 *   bun run src/main.ts --check    build everything, print the wiring, exit without reading the world
 */
import { resolve } from "node:path";
import { PzAdapter } from "./adapters/pz/pz-adapter";
import { Brain, type LlmConfig } from "./core/brain";
import { MindRepo } from "./core/mind-repo";
import { RuntimeLoop } from "./core/runtime-loop";
import { HudServer } from "./hud/server";

export interface MyelinConfig {
  bridgeUrl: string;
  objectsLuaPath: string | undefined;
  llm: LlmConfig;
  mindDir: string;
  deployKeyPath: string | undefined;
  autoPush: boolean;
  repoDisplay: string;
  hudPort: number;
  hudHost: string;
  hudToken: string | undefined;
  tickMs: number;
  brainIntervalMs: number;
}

type Env = Record<string, string | undefined>;

function numberFrom(env: Env, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${key} must be a number, got "${raw}"`);
  return value;
}

function flag(env: Env, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = raw.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

/** Every setting the entry point reads, with the defaults a `--check` run can stand on. */
export function loadConfig(env: Env = process.env): MyelinConfig {
  return {
    bridgeUrl: env.MYELIN_BRIDGE_URL?.trim() || "http://127.0.0.1:18799",
    objectsLuaPath: env.MYELIN_OBJECTS_LUA?.trim() || undefined,
    llm: {
      baseUrl: env.MYELIN_LLM_BASE_URL?.trim() || "https://api.openai.com/v1",
      model: env.MYELIN_LLM_MODEL?.trim() || "gpt-4o-mini",
      apiKey: env.MYELIN_LLM_API_KEY?.trim() || undefined,
      temperature: env.MYELIN_LLM_TEMPERATURE === undefined ? undefined : numberFrom(env, "MYELIN_LLM_TEMPERATURE", 0.4),
      maxTokens: env.MYELIN_LLM_MAX_TOKENS === undefined ? undefined : numberFrom(env, "MYELIN_LLM_MAX_TOKENS", 0),
    },
    mindDir: resolve(env.MYELIN_MIND_DIR?.trim() || "../myelin-pz-mind"),
    deployKeyPath: env.MYELIN_DEPLOY_KEY_PATH?.trim() || undefined,
    autoPush: flag(env, "MYELIN_AUTO_PUSH", false),
    repoDisplay: env.MYELIN_REPO_DISPLAY?.trim() || "github.com/maxesisnclaw/myelin-pz-mind",
    hudPort: numberFrom(env, "MYELIN_HUD_PORT", 18999),
    hudHost: env.MYELIN_HUD_HOST?.trim() || "127.0.0.1",
    hudToken: env.MYELIN_HUD_TOKEN?.trim() || undefined,
    tickMs: numberFrom(env, "MYELIN_TICK_MS", 250),
    brainIntervalMs: numberFrom(env, "MYELIN_BRAIN_INTERVAL_MS", 20000),
  };
}

export interface Wiring {
  adapter: PzAdapter;
  mind: MindRepo;
  runtime: RuntimeLoop;
  brain: Brain;
  hud: HudServer;
}

/** Build the whole graph without starting a loop or reading the world. */
export function wire(config: MyelinConfig): Wiring {
  const adapter = new PzAdapter({ baseUrl: config.bridgeUrl, objectsLuaPath: config.objectsLuaPath });
  const mind = new MindRepo({
    dir: config.mindDir,
    autoPush: config.autoPush,
    deployKeyPath: config.deployKeyPath,
    log: (line) => console.log(`[mind] ${line}`),
  });
  mind.open();

  const runtime = new RuntimeLoop({
    adapter,
    mind,
    repoDisplay: config.repoDisplay,
    tickMs: config.tickMs,
    brainIntervalMs: config.brainIntervalMs,
    onEvent: () => undefined,
  });

  const brain = new Brain({
    llm: config.llm,
    manual: adapter.manual ?? "",
    tools: {
      adapter,
      mind,
      latestRaw: () => runtime.latest,
      runSkill: async (skill, params) => runtime.startSkill(skill, params),
    },
  });
  runtime.attachBrain(brain);

  const hud = new HudServer({
    runtime,
    port: config.hudPort,
    hostname: config.hudHost,
    token: config.hudToken,
    repoDisplay: config.repoDisplay,
  });

  return { adapter, mind, runtime, brain, hud };
}

async function check(): Promise<void> {
  const config = loadConfig();
  console.log(`bridge      ${config.bridgeUrl}`);
  console.log(`model       ${config.llm.model} @ ${config.llm.baseUrl}${config.llm.apiKey ? " (key loaded)" : " (no key)"}`);
  console.log(`mind        ${config.mindDir}`);
  console.log(`auto push   ${config.autoPush ? "on" : "off"}`);
  console.log(`repo        ${config.repoDisplay}`);
  console.log(`hud         ${config.hudHost}:${config.hudPort}${config.hudToken ? " (token required)" : ""}`);

  const wiring = wire({ ...config, hudPort: 0 });
  const files = wiring.mind.listFiles();
  console.log(`modules     ${files.length}: ${files.join(", ")}`);
  wiring.hud.start();
  const status = (await (await fetch(`${wiring.hud.url}/status`)).json()) as Record<string, unknown>;
  const state = status.state as Record<string, unknown>;
  const modules = Array.isArray(state.modules) ? state.modules.length : 0;
  console.log(`hud check   ${wiring.hud.url}/status ok=${String(status.ok)} modules=${modules}`);
  wiring.hud.stop();
  wiring.hud.start();
  const overlay = await fetch(`${wiring.hud.url}/overlay`);
  console.log(`overlay     HTTP ${overlay.status} ${overlay.headers.get("content-type") ?? ""}`);
  wiring.hud.stop();
  console.log("check ok    nothing touched the world");
}

async function run(): Promise<void> {
  const config = loadConfig();
  const wiring = wire(config);
  wiring.hud.start();
  wiring.runtime.start();
  console.log(`myelin up   overlay ${wiring.hud.url}/overlay  standby ${wiring.hud.url}/standby  status ${wiring.hud.url}/status`);

  const shutdown = (): void => {
    console.log("myelin down");
    wiring.runtime.stop();
    wiring.hud.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (import.meta.main) {
  const wantsCheck = process.argv.includes("--check");
  if (wantsCheck) await check();
  else await run();
}
