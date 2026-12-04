/**
 * The entry point. One process: environment adapter → mind repository → fast loop → thinking loop → generation
 * cycle → stream shell (HUD, OBS, Livehime, Bilibili danmaku, spend, doorbell).
 *
 * Everything it needs comes from `MYELIN_*` environment variables (or a git-ignored `.env` next to this package);
 * `PZ_*` names are accepted for the values the previous install already had. Nothing on the machine is modified
 * by starting it, and it never touches another process's files.
 *
 *   bun run src/main.ts            start for real
 *   bun run src/main.ts --check    build everything, print the wiring, touch nothing
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PzAdapter } from "./adapters/pz/pz-adapter";
import { Brain, type LlmConfig } from "./core/brain";
import { EnvironmentChangelogStore } from "./core/env-changelog";
import { LifeNote } from "./core/life-note";
import { describeMindTaskResult, MindTaskRunner } from "./core/mind-task";
import { MindRepo } from "./core/mind-repo";
import { RuntimeLoop } from "./core/runtime-loop";
import { HudServer } from "./hud/server";
import { ActivityTracker } from "./stream/activity-tracker";
import { BilibiliDanmaku, DanmakuInbox, loadBilibiliConfig, type BilibiliConfig } from "./stream/bilibili-danmaku";
import { GenerationCycle, type WorldHealth, type WorldPort } from "./stream/generation-cycle";
import { LivehimeIpc, LivehimeLink, loadLivehimeConfig, type LivehimeConfig } from "./stream/livehime-ipc";
import { MaintainerPing, loadPingConfig, type PingConfig } from "./stream/maintainer-ping";
import { ObsController, loadObsConfig, type ObsConfig } from "./stream/obs-controller";
import { TokenCost, loadPriceConfig, type TokenPrices } from "./stream/token-cost";

export interface MyelinConfig {
  /** `data/`: logs, generations, token ledger. */
  dataDir: string;
  bridgeUrl: string;
  objectsLuaPath: string | undefined;
  llm: LlmConfig;
  /** The model's real context window and native output ceiling, never a shrunk convenience value. */
  contextWindow: number;
  maxOutputTokens: number;
  /** When a context handover becomes desirable / forced, and how slow TTFT has to be to count. */
  handover: { softContextRatio: number; hardContextRatio: number; ttftThresholdMs: number };
  mindRepo: string;
  deployKeyPath: string | undefined;
  autoPush: boolean;
  /** Route A scaffolding: when false, L1 JS modules are locked and background coding tasks are disabled. */
  allowCodeEvolution: boolean;
  repoDisplay: string;
  port: number;
  host: string;
  hudToken: string | undefined;
  tickMs: number;
  brainIntervalMs: number;
  obs: ObsConfig;
  livehime: LivehimeConfig;
  bilibili: BilibiliConfig;
  price: TokenPrices;
  currencyRate: number;
  currencySymbol: string;
  ping: PingConfig;
  generationPreset: string;
  standbyMs: number;
  characterName: string;
}

type Env = Record<string, string | undefined>;

function numberFrom(env: Env, keys: string[], fallback: number): number {
  for (const key of keys) {
    const raw = env[key];
    if (raw === undefined || raw.trim() === "") continue;
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new Error(`${key} must be a number, got "${raw}"`);
    return value;
  }
  return fallback;
}

function flag(env: Env, keys: string[], fallback: boolean): boolean {
  for (const key of keys) {
    const raw = env[key];
    if (raw === undefined || raw.trim() === "") continue;
    const value = raw.trim().toLowerCase();
    return value === "1" || value === "true" || value === "yes" || value === "on";
  }
  return fallback;
}

function text(env: Env, keys: string[], fallback: string): string {
  for (const key of keys) {
    const raw = env[key]?.trim();
    if (raw !== undefined && raw !== "") return raw;
  }
  return fallback;
}

/** A minimal `.env` reader: `KEY=value`, `#` comments, optional quotes; an existing variable is never overridden. */
export function loadDotEnv(file: string): Env {
  if (!existsSync(file)) return {};
  const out: Env = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (match === null) continue;
    let value = match[2]!.trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[match[1]!] = value;
  }
  return out;
}

/** Every setting the entry point reads. A `.env` next to the package fills the gaps; a real env var wins. */
export function loadConfig(base: Env = process.env): MyelinConfig {
  const dotenv = loadDotEnv(join(import.meta.dir, "../.env"));
  const env: Env = { ...dotenv, ...base };
  const repoRoot = resolve(import.meta.dir, "..");
  const priceConfig = loadPriceConfig((key) => env[key]);
  const contextWindow = numberFrom(env, ["MYELIN_LLM_CONTEXT_WINDOW"], 1_000_000);
  const maxOutputTokens = numberFrom(env, ["MYELIN_LLM_MAX_TOKENS", "PZ_LLM_MAX_OUTPUT_TOKENS"], 384_000);
  return {
    dataDir: resolve(text(env, ["MYELIN_DATA_DIR"], join(repoRoot, "data"))),
    bridgeUrl: text(env, ["MYELIN_BRIDGE_URL", "PZ_BRIDGE_URL"], "http://127.0.0.1:18799"),
    objectsLuaPath: text(env, ["MYELIN_OBJECTS_LUA"], "") || undefined,
    contextWindow,
    maxOutputTokens,
    handover: {
      softContextRatio: numberFrom(env, ["MYELIN_HANDOVER_SOFT_RATIO"], 0.2),
      hardContextRatio: numberFrom(env, ["MYELIN_HANDOVER_HARD_RATIO"], 0.9),
      ttftThresholdMs: numberFrom(env, ["MYELIN_HANDOVER_TTFT_MS"], 6_000),
    },
    llm: {
      baseUrl: text(env, ["MYELIN_LLM_BASE_URL", "PZ_LLM_BASE_URL"], "https://api.openai.com/v1"),
      model: text(env, ["MYELIN_LLM_MODEL", "PZ_LLM_MODEL"], "gpt-4o-mini"),
      apiKey: text(env, ["MYELIN_LLM_API_KEY", "PZ_LLM_API_KEY"], "") || undefined,
      temperature:
        env.MYELIN_LLM_TEMPERATURE === undefined && env.PZ_LLM_TEMPERATURE === undefined
          ? undefined
          : numberFrom(env, ["MYELIN_LLM_TEMPERATURE", "PZ_LLM_TEMPERATURE"], 0.4),
      maxTokens: maxOutputTokens,
    },
    mindRepo: resolve(text(env, ["MYELIN_MIND_REPO", "MYELIN_MIND_DIR"], join(repoRoot, "../myelin-pz-mind"))),
    deployKeyPath: text(env, ["MYELIN_MIND_DEPLOY_KEY", "MYELIN_DEPLOY_KEY_PATH"], "") || undefined,
    autoPush: flag(env, ["MYELIN_MIND_AUTO_PUSH", "MYELIN_AUTO_PUSH"], false),
    allowCodeEvolution: env.MYELIN_ALLOW_CODE_EVOLUTION?.trim() !== "false",
    repoDisplay: text(env, ["MYELIN_MIND_REPO_DISPLAY", "MYELIN_REPO_DISPLAY"], "github.com/maxesisnclaw/myelin-pz-mind"),
    port: numberFrom(env, ["MYELIN_PORT", "MYELIN_HUD_PORT"], 18999),
    host: text(env, ["MYELIN_HUD_HOST"], "0.0.0.0"),
    hudToken: text(env, ["MYELIN_HUD_TOKEN"], "") || undefined,
    tickMs: numberFrom(env, ["MYELIN_TICK_MS"], 250),
    brainIntervalMs: numberFrom(env, ["MYELIN_BRAIN_INTERVAL_MS", "MYELIN_L2_INTERVAL_MS"], 20_000),
    obs: loadObsConfig((key) => env[key]),
    livehime: loadLivehimeConfig((key) => env[key]),
    bilibili: loadBilibiliConfig((key) => env[key]),
    price: priceConfig.price,
    currencyRate: priceConfig.currencyRate,
    currencySymbol: priceConfig.currencySymbol,
    ping: loadPingConfig((key) => env[key]),
    generationPreset: text(env, ["MYELIN_GENERATION_PRESET"], "Apocalypse"),
    standbyMs: numberFrom(env, ["MYELIN_STANDBY_MS"], 30_000),
    characterName: text(env, ["MYELIN_CHARACTER_NAME"], "Myelin"),
  };
}

/** Structured log: one JSON object per line in `data/logs/runtime.jsonl`, and a readable line on stdout. */
export class JsonlLogger {
  private readonly file: string;
  private readonly mirror: boolean;

  constructor(file: string, mirror = true) {
    this.file = file;
    this.mirror = mirror;
    mkdirSync(dirname(file), { recursive: true });
  }

  log(event: string, data: Record<string, unknown> = {}): void {
    const line = JSON.stringify({ at: new Date().toISOString(), event, ...data });
    try {
      appendFileSync(this.file, `${line}\n`, "utf8");
    } catch {
      // a full disk must not take the loop down
    }
    if (this.mirror) console.log(line);
  }
}

export interface Wiring {
  config: MyelinConfig;
  adapter: PzAdapter;
  mind: MindRepo;
  runtime: RuntimeLoop;
  activity: ActivityTracker;
  brain: Brain;
  mindTasks: MindTaskRunner | null;
  hud: HudServer;
  generation: GenerationCycle;
  obs: ObsController;
  ipc: LivehimeIpc;
  livehime: LivehimeLink;
  danmaku: BilibiliDanmaku;
  inbox: DanmakuInbox;
  tokens: TokenCost;
  ping: MaintainerPing;
  logger: JsonlLogger;
}

/** The bridge view the one-second poller last read; `/status` and the scene rule both use it. */
interface HealthCell {
  value: WorldHealth | null;
}

/** Build the whole graph without starting a loop, opening a socket or reading the world. */
export function wire(config: MyelinConfig): Wiring {
  const logger = new JsonlLogger(join(config.dataDir, "logs", "runtime.jsonl"));
  const adapter = new PzAdapter({ baseUrl: config.bridgeUrl, objectsLuaPath: config.objectsLuaPath });
  const mind = new MindRepo({
    dir: config.mindRepo,
    autoPush: config.autoPush,
    deployKeyPath: config.deployKeyPath,
    allowCodeEvolution: config.allowCodeEvolution,
    log: (line) => logger.log("mind", { line }),
  });
  mind.open();

  const tokens = new TokenCost({
    file: join(config.dataDir, "token-usage.jsonl"),
    price: config.price,
    currencyRate: config.currencyRate,
    currencySymbol: config.currencySymbol,
  });
  const ping = new MaintainerPing({
    config: config.ping,
    roomId: () => config.bilibili.roomId ?? "singleplayer",
    log: (event, data) => logger.log(event, data),
  });

  const inboxHolder: { current: DanmakuInbox | null } = { current: null };
  const healthCell: HealthCell = { value: null };

  const changelogStore = new EnvironmentChangelogStore(join(config.dataDir, "seen-env-changes.json"));
  const lifeNote = new LifeNote({ file: join(config.dataDir, "life-note.md") });
  const activity = new ActivityTracker({
    onDayMilestone: (milestone) => logger.log("day_milestone", { ...milestone }),
  });

  const runtime = new RuntimeLoop({
    adapter,
    mind,
    repoDisplay: config.repoDisplay,
    tickMs: config.tickMs,
    brainIntervalMs: config.brainIntervalMs,
    fallbackName: config.characterName,
    cost: () => tokens.window(),
    danmakuFeed: { take: () => inboxHolder.current?.take() ?? null },
    changelogStore,
    activity,
    onFault: (kind) => ping.noteCrash(kind),
    onHealthy: () => ping.noteRecovered(),
    onEvent: (event) => {
      if (event.type === "reflex") {
        logger.log("reflex_guard", {
          slot: event.slot,
          reason: event.reason,
          action: event.action,
          ...(event.interrupted !== undefined ? { interrupted: event.interrupted } : {}),
          ...(event.origin !== undefined ? { origin: event.origin } : {}),
        });
      }
    },
  });

  const mindTasks: MindTaskRunner | null = config.allowCodeEvolution
    ? new MindTaskRunner({
        mind,
        llm: config.llm,
        manual: adapter.manual ?? "",
        contextWindow: config.contextWindow,
        maxOutputTokens: config.maxOutputTokens,
        situation: () => runtime.situationSnapshot(),
        latestRaw: () => runtime.latest,
        onUsage: (usage) => {
          tokens.record(config.llm.model, usage);
          logger.log("mind_task_call", { usage });
        },
        onComplete: (result) => {
          logger.log("mind_task_done", {
            id: result.id,
            status: result.status,
            goals: result.goal,
            commits: result.commits.map((commit) => commit.sha.slice(0, 7)),
            summary: result.summary,
            error: result.error ?? null,
          });
          runtime.wakeL2(describeMindTaskResult(result));
        },
        onEvent: (event) => {
          const task = event.task;
          logger.log("mind_task_event", { kind: event.type, id: task.id, goal: "goal" in task ? task.goal : "" });
        },
      })
    : null;

  const brain = new Brain({
    llm: config.llm,
    manual: adapter.manual ?? "",
    lifeNote,
    allowCodeEvolution: config.allowCodeEvolution,
    contextWindow: config.contextWindow,
    maxOutputTokens: config.maxOutputTokens,
    handover: {
      ...config.handover,
      onEvent: (event) => logger.log("context_handover", event),
    },
    onLlmCall: (metrics) => logger.log("l2_metrics", { ...metrics }),
    tools: {
      adapter,
      mind,
      latestRaw: () => runtime.latest,
      runSkill: async (skill, params) => runtime.startSkill(skill, params),
      callSyscall: (name, params) => runtime.startSyscall(name, params),
      ...(mindTasks === null
        ? {}
        : { mindTasks: { spawn: (input) => mindTasks.spawn(input), status: () => mindTasks.status() } }),
    },
  });
  runtime.attachBrain(brain);
  brain.subscribe((event) => {
    if (event.type === "usageDelta") {
      tokens.record(config.llm.model, event.usage);
      logger.log("l2_call", { usage: event.usage, cost24h: tokens.window().text, contextMetrics: brain.contextMetrics });
    }
    if (event.type === "tool") {
      logger.log("l2_tool", {
        name: event.name,
        ok: event.ok,
        argsSummary: event.argsSummary ?? "",
        resultSummary: event.resultSummary ?? "",
      });
    }
    if (event.type === "error") logger.log("l2_error", { error: event.error });
  });

  const generation = new GenerationCycle({
    dataDir: config.dataDir,
    world: adapter as unknown as WorldPort,
    review: (packet) => runtime.reviewGeneration(packet),
    activitySummary: () => activity.summary(),
    onStart: () => runtime.resetForNewGeneration(),
    onRunEnded: (run) => ping.noteRunEnded(run.aliveMs),
    onEvent: (event) =>
      logger.log("generation_event", { kind: event.kind, generation: event.view.generation, detail: event.detail }),
    log: (event, data) => logger.log(event, data),
    preset: config.generationPreset,
    standbyMs: config.standbyMs,
  });
  runtime.attachGeneration(generation);

  const obs = new ObsController({
    config: config.obs,
    log: (event, data) => logger.log(event, data),
  });

  const ipc = new LivehimeIpc({
    enabled: config.livehime.enabled,
    pipe: config.livehime.pipe,
    log: (event, data) => logger.log(event, data),
  });
  const livehime = new LivehimeLink({
    ipc,
    output: obs,
    log: (event, data) => logger.log(event, data),
    onHostStop: (addr) => {
      ping.trigger(`直播间已停播（Livehime 收到停播指令：${addr.server}，可能是平台切播或主动下播）`, true);
    },
  });

  const danmaku = new BilibiliDanmaku({
    config: config.bilibili,
    onMessage: (message) => inboxHolder.current?.ingest(message),
    log: (event, data) => logger.log(event, data),
  });
  const inbox = new DanmakuInbox({
    hostUid: config.bilibili.hostUid,
    wake: (block) => runtime.wakeL2(block),
    directive: (order) => void runtime.directive(order),
    canWake: () => !runtime.isThinking && !generation.dead,
    log: (event, data) => logger.log(event, data),
  });
  inboxHolder.current = inbox;

  let liveCache: { at: number; value: number | null } = { at: 0, value: null };
  const liveStatusOfRoom = async (): Promise<number | null> => {
    const roomId = config.bilibili.roomId;
    if (roomId === null) return null;
    if (Date.now() - liveCache.at < 15_000) return liveCache.value;
    try {
      const response = await fetch(`https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${roomId}`, {
        headers: { "User-Agent": "Mozilla/5.0", Referer: "https://live.bilibili.com/" },
        signal: AbortSignal.timeout(5_000),
      });
      const body = (await response.json()) as { code?: number; data?: { live_status?: number } };
      const value = typeof body.data?.live_status === "number" ? body.data.live_status : null;
      liveCache = { at: Date.now(), value };
      return value;
    } catch {
      return liveCache.value;
    }
  };

  const hud = new HudServer({
    runtime,
    port: config.port,
    hostname: config.host,
    token: config.hudToken,
    repoDisplay: config.repoDisplay,
    statusExtra: async () => {
      const snapshot = runtime.getState();
      const audio = await obs.getInputVolume("PZ-Audio");
      const mute = await obs.getInputMute("PZ-Audio");
      return {
        generation: generation.view(),
        character: snapshot.character,
        inGame: healthCell.value?.inGame ?? null,
        gameState: healthCell.value?.gameState ?? null,
        playerDead: healthCell.value?.playerDead ?? null,
        obs: obs.status(),
        audio: {
          input: "PZ-Audio",
          db:
            typeof audio.data?.inputVolumeDb === "number"
              ? Math.round(Number(audio.data.inputVolumeDb) * 10) / 10
              : null,
          muted: mute.data?.inputMuted === true,
        },
        livehime: livehime.status(),
        danmaku: { ...danmaku.status(), liveStatus: await liveStatusOfRoom() },
        mindRepo: {
          dir: mind.dir,
          display: config.repoDisplay,
          autoPush: config.autoPush,
          deployKey: config.deployKeyPath !== undefined,
          commits: snapshot.commits,
          lastCommitAt: snapshot.commits[0]?.at ?? null,
        },
        cost24h: tokens.window(),
        contextMetrics: brain.contextMetrics,
        currentActivity: activity.summary(),
        maintainerPing: ping.status(),
        mindTasks: mindTasks ? mindTasks.status() : { enabled: false, running: null, queued: [], recent: [] },
        allowCodeEvolution: config.allowCodeEvolution,
      };
    },
  });

  const wiring: Wiring & { healthCell: HealthCell } = {
    config,
    adapter,
    mind,
    runtime,
    activity,
    brain,
    mindTasks,
    hud,
    generation,
    obs,
    ipc,
    livehime,
    danmaku,
    inbox,
    tokens,
    ping,
    logger,
    healthCell,
  };
  return wiring;
}

/** The last bridge health the poller read (null before the first successful read). */
export function healthOf(wiring: Wiring): WorldHealth | null {
  return (wiring as Wiring & { healthCell?: HealthCell }).healthCell?.value ?? null;
}

async function check(): Promise<void> {
  const config = loadConfig();
  console.log(`bridge      ${config.bridgeUrl}`);
  console.log(`model       ${config.llm.model} @ ${config.llm.baseUrl}${config.llm.apiKey ? " (key loaded)" : " (no key)"}`);
  console.log(`limits      window ${config.contextWindow} / max output ${config.maxOutputTokens}`);
  console.log(
    `handover    soft ${config.handover.softContextRatio} hard ${config.handover.hardContextRatio} ttft ${config.handover.ttftThresholdMs} ms`,
  );
  console.log(`data        ${config.dataDir}`);
  console.log(`mind        ${config.mindRepo}`);
  console.log(`code evol   ${config.allowCodeEvolution ? "on" : "off (route A)"}`);
  console.log(`auto push   ${config.autoPush ? "on" : "off"}`);
  console.log(`repo        ${config.repoDisplay}`);
  console.log(`hud         ${config.host}:${config.port}${config.hudToken ? " (token required)" : ""}`);
  console.log(`obs         ${config.obs.url ?? "off"} scene ${config.obs.sceneAi} / ${config.obs.sceneStandby}`);
  console.log(`livehime    ${config.livehime.enabled ? config.livehime.pipe : "off"}`);
  console.log(`bilibili    ${config.bilibili.roomId ?? "off"}${config.bilibili.sessdata ? " (cookie loaded)" : ""}`);

  const wiring = wire({ ...config, port: 0 });
  const files = wiring.mind.listFiles();
  console.log(`modules     ${files.length}: ${files.join(", ")}`);
  console.log(`generation  ${wiring.generation.generation} (${wiring.generation.ledger.runs.length} finished runs)`);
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
  const { logger, runtime, generation, obs, ipc, livehime, danmaku, hud } = wiring;
  const cell = (wiring as Wiring & { healthCell: HealthCell }).healthCell;

  logger.log("myelin_up", {
    data: config.dataDir,
    generation: generation.generation,
    bridge: config.bridgeUrl,
    model: config.llm.model,
    contextWindow: config.contextWindow,
    maxOutputTokens: config.maxOutputTokens,
    handover: config.handover,
    hud: `${config.host}:${config.port}`,
    obs: config.obs.url !== null,
    livehime: config.livehime.enabled,
    danmaku: config.bilibili.roomId !== null,
    autoPush: config.autoPush,
    allowCodeEvolution: config.allowCodeEvolution,
  });

  hud.start();
  runtime.start();
  obs.start();
  ipc.start();
  livehime.start();
  livehime.requireStreaming(true);
  danmaku.start();

  let polling = false;
  const poller = setInterval(() => {
    if (polling) return;
    polling = true;
    void (async () => {
      try {
        const health = await wiring.adapter.health();
        cell.value = health;
        const wasDead = generation.dead;
        generation.observeHealth(health);
        if (generation.dead !== wasDead) runtime.syncGeneration();
        obs.update({
          inGame: health.inGame,
          playerDead: health.playerDead,
          countdown: generation.dead,
          gameState: health.gameState,
        });
        const stream = await obs.getStreamStatus();
        if (stream.ok) livehime.noteOutput(stream.active === true, stream.timecode ?? null);
        // Never await respawn inside the 1 s poller: respawn takes 30–120 s and blocking here starves
        // `livehime.noteOutput`, causing the stall detector to restart a healthy RTMP stream every 20 s.
        void generation.tick().then(
          () => {
            if (generation.dead !== wasDead) runtime.syncGeneration();
          },
          (error) => {
            logger.log("generation_tick_failed", { error: error instanceof Error ? error.message : String(error) });
          },
        );
      } catch (error) {
        logger.log("health_poll_failed", { error: error instanceof Error ? error.message : String(error) });
      } finally {
        polling = false;
      }
    })();
  }, 1_000);

  console.log(
    `myelin up   overlay ${hud.url}/overlay  standby ${hud.url}/standby  status ${hud.url}/status  generation ${generation.generation}`,
  );

  const shutdown = async (): Promise<void> => {
    logger.log("myelin_down", { generation: generation.generation });
    clearInterval(poller);
    runtime.stop();
    livehime.stop();
    obs.stop();
    ipc.stop();
    danmaku.stop();
    hud.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

if (import.meta.main) {
  const wantsCheck = process.argv.includes("--check");
  if (wantsCheck) await check();
  else await run();
}
