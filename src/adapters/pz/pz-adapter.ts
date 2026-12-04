/**
 * Project Zomboid, as a thin raw adapter. It fetches the bridge's observations and forwards atomic
 * primitives. No tactics, no trimming, no opinions about the game live here — that is the soft layer's job.
 */
import type { EnvironmentAdapter, EnvironmentChange, RawSnapshot, SyscallResult, SyscallSpec } from "../../core/adapter";
import { readFileSync } from "node:fs";
import { attachLandmarks, extractLandmarks, parseObjectsLua, type Landmark } from "./pz-landmarks";
import { PZ_WORLD_MANUAL } from "./pz-world-spec";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface PzAdapterOptions {
  baseUrl?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  navLeaseMs?: number;
  combatLeaseMs?: number;
  /** How often a long-running intent is re-sent so its bridge-side lease never lapses. */
  renewMs?: number;
  /** How often `/ctl/state` is read while waiting for an intent to finish. */
  pollMs?: number;
  /** How long `clear_pocket` must stay idle with an empty pocket before releasing as `calm`. */
  clearPocketCalmMs?: number;
  /** Landmarks known ahead of time (tests, or a map loaded once at boot). */
  landmarks?: readonly Landmark[];
  /** Path to the map's `objects.lua`; read once on the first snapshot, never per tick. */
  objectsLuaPath?: string;
  /** How many nearby landmarks hang on `raw().data.landmarks`. */
  landmarkLimit?: number;
  /** Ignore landmarks farther than this many tiles. */
  landmarkMaxDist?: number;
  /** Whether the bridge's human_takeover guard stays enabled; defaults to `process.env.MYELIN_HUMAN_GUARD !== "false"`. */
  humanGuard?: boolean;
}

export class PzBridgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PzBridgeError";
  }
}

interface BridgeResponse {
  status: number;
  body: Record<string, unknown>;
}

const OBSERVATION_ROUTES = [
  ["state", "/state"],
  ["inventory", "/inventory"],
  ["control", "/ctl/state"],
  ["sectors", "/sectors"],
  ["doors", "/nearby/doors"],
  ["containers", "/containers"],
  ["fences", "/fences"],
  ["beds", "/nearby/beds"],
  ["fixtures", "/nearby/fixtures"],
  ["ui", "/ui/windows"],
] as const;

const NAV_PARAM_KEYS = [
  "run",
  "allowWindow",
  "allowHop",
  "clearance",
  "timeoutMs",
  "arrivalRadius",
  "threatGuard",
  "bleedGuard",
  "onThreat",
  "maxDetours",
  "humanGuard",
] as const;

/** Release reasons that mean the order did get done; every other reason is reported as a failure. */
const INTENT_DONE_REASONS: ReadonlySet<string> = new Set([
  "nav_arrived",
  "peeled",
  "fuse_cleared",
  "calm",
  "arrived",
  "done",
]);

/** A sleep that gives up as soon as the caller aborts, so a release is never held up by a poll interval. */
function waitFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    signal.addEventListener("abort", done, { once: true });
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function pick(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of keys) {
    if (source[key] !== undefined) picked[key] = source[key];
  }
  return picked;
}

const COMPASS_ZH: Record<string, string> = {
  北: "N",
  东北: "NE",
  东: "E",
  东南: "SE",
  南: "S",
  西南: "SW",
  西: "W",
  西北: "NW",
};

function normalizeCompassDir(raw: string): string {
  const trimmed = raw.trim();
  return COMPASS_ZH[trimmed] ?? trimmed.toUpperCase();
}

function requireNumber(params: Record<string, unknown>, key: string): number {
  const value = params[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new PzBridgeError(`parameter "${key}" must be a finite number`);
  }
  return value;
}

function requireString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new PzBridgeError(`parameter "${key}" must be a non-empty string`);
  }
  return value;
}

const spec = (name: string, description: string, paramsSchema: Record<string, unknown>, longRunning = false): SyscallSpec => ({
  name,
  description,
  paramsSchema,
  ...(longRunning ? { longRunning: true } : {}),
});

const pointSchema = {
  type: "object",
  properties: {
    x: { type: "number" },
    y: { type: "number" },
    z: { type: "number" },
  },
  required: ["x", "y"],
};

export const PZ_SYSCALLS: readonly SyscallSpec[] = [
  spec("nav_goto", "Navigate to a tile, through doors and stairs where the navigator allows.", { ...pointSchema }, true),
  spec("nav_head", "Walk in a compass direction for a distance.", {
    type: "object",
    properties: { dir: { type: "string" }, dist: { type: "number" } },
    required: ["dir", "dist"],
  }, true),
  spec("nav_approach", "Approach an object or container and stop at arm's length.", pointSchema, true),
  spec("nav_room", "Navigate to a named or defined room.", {
    type: "object",
    properties: {
      roomName: { type: "string" },
      roomDefId: { type: "number" },
      buildingDefId: { type: "number" },
      z: { type: "number" },
    },
  }, true),
  spec("nav_enter", "Enter a building by definition id or by a tile inside it.", {
    type: "object",
    properties: { buildingDefId: { type: "number" }, x: { type: "number" }, y: { type: "number" } },
  }, true),
  spec("combat_stance", "Hold a combat stance such as clear_pocket, peel_retreat or hold_doorway.", {
    type: "object",
    properties: {
      stance: { type: "string" },
      anchor: { type: "object" },
      params: { type: "object" },
    },
    required: ["stance"],
  }, true),
  spec("door_toggle", "Open, close, lock or unlock a door or window by object key.", {
    type: "object",
    properties: {
      objectKey: { type: "string" },
      op: { type: "string" },
      preferSide: { type: "string" },
    },
    required: ["objectKey"],
  }),
  spec("climb_window", "Climb through a window without smashing it.", {
    type: "object",
    properties: { objectKey: { type: "string" } },
    required: ["objectKey"],
  }),
  spec("transfer_item", "Move one item between the inventory, a bag, a container or the floor.", {
    type: "object",
    properties: { itemId: { type: "number" }, from: { type: "string" }, to: { type: "string" } },
    required: ["itemId", "from", "to"],
  }),
  spec("wear_item", "Wear a carried garment, shoes or wearable container.", {
    type: "object",
    properties: { itemId: { type: "number" } },
    required: ["itemId"],
  }),
  spec("equip_weapon", "Equip a carried melee weapon or firearm.", {
    type: "object",
    properties: { itemId: { type: "number" } },
    required: ["itemId"],
  }),
  spec("bandage", "Bandage every untreated wound with carried clean bandages.", {
    type: "object",
    properties: { emergency: { type: "boolean" } },
  }),
  spec("interact_menu", "Query the game's own right-click context menu options (with integer path indices and digest) for an item or world tile.", {
    type: "object",
    properties: {
      target: { type: "object" },
      maxDepth: { type: "number" },
      includeUnavailable: { type: "boolean" },
    },
    required: ["target"],
  }),
  spec("interact_invoke", "Invoke one entry of the game's own context menu for a target.", {
    type: "object",
    properties: {
      target: { type: "object" },
      path: { type: "array" },
      expectFn: { type: "string" },
      digest: { type: "string" },
    },
    required: ["target", "path"],
  }),
  spec("sleep", "Walk to a bed and sleep.", {
    type: "object",
    properties: { objectKey: { type: "string" } },
    required: ["objectKey"],
  }),
  spec(
    "ui_action",
    "Interact with any visible game UI window or game speed: click a button, close a Lua window, or set game speed (0..4, 1 = normal/unpause).",
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ["click_button", "close", "set_speed"] },
        windowId: { type: "string" },
        buttonIndex: { type: "number" },
        internal: { type: "string" },
        buttonText: { type: "string" },
        speed: { type: "number" },
      },
      required: ["action"],
    },
  ),
  spec("release_body", "Drop the cerebellum's hold on the body at once.", {
    type: "object",
    properties: { reason: { type: "string" } },
  }),
];

export const PZ_ENVIRONMENT_CHANGELOG: readonly EnvironmentChange[] = [
  {
    id: "pz-compass-zh-en-2026-12-02",
    at: "2026-12-02",
    summary:
      "nav_head 与 combat_stance 的方位参数现在统一直接支持英文 8 向罗盘（N/NE/E/SE/S/SW/W/NW），也兼容中文方位；不再需要硬把方位翻成中文才能发送。",
  },
  {
    id: "pz-starter-clothing-2026-12-03",
    at: "2026-12-03",
    summary:
      "Bridge 0.7.6 修复了自动新建存档未走原生默认着装流程的问题：从新开世代起，角色出生默认穿着游戏标准的初始衣裤、袜子与鞋子（shoesCondition > 0），不再光身赤脚开局；原有赤脚/找鞋代码仍可在将来鞋子磨坏或脱落后作为兜底，但「开局必赤脚」的前提已不成立。",
  },
  {
    id: "pz-ui-plane-2026-12-03",
    at: "2026-12-03",
    summary:
      "Bridge 0.7.7 与 PzAdapter 新增通用 UI 平面：raw.ui 现在原样暴露当前游戏暂停态（paused、gameSpeed）与所有可见顶层窗口（windowId、className、title、text、closable、buttons[{index,internal,text,enabled}]）；并新增通用原子原语 ui_action（click_button / close / set_speed），可自主读取并操作任意游戏弹窗、确认框或解除意外暂停。",
  },
  {
    id: "pz-landmarks-enabled-2026-12-03",
    at: "2026-12-03",
    summary:
      "城镇地图数据（objects.lua）现已正确挂载，raw.landmarks 不再是空数组，会持续提供周边 400 格内的城镇地标（如超市、警局、学校、教堂、汽修/废车场、消防局等及其方位、距离与价值），可用于制定真正的跨区域宏观主线。",
  },
  {
    id: "pz-life-note-landmarks-2026-12-03",
    at: "2026-12-03",
    summary:
      "raw.landmarks 改为按类别保底：默认视野扩到 600 格、最多 12 个，每种地标先各自保留最近的一个，剩下的名额才按距离补齐（结果仍按距离升序），消防局这类远一点的高价值地点不会再被多个同类近点挤掉；同时 L2 有了持久的本世活笔记 —— read_note 读全文、write_note 整篇重写，适合记录大目标、坐标、路线与通过条件、据点与备忘，后台会在窗口或首字延迟越线时自动无感换代并把笔记整理成新版。",
  },
  {
    id: "pz-physics-knowledge-reflex-reset-2026-12-03",
    at: "2026-12-03",
    summary:
      "原语手册已补齐世界基础物理机制（步行快于普通僵尸且安静、奔跑噪音极大易引尸潮、绕建筑与进屋关门可断视线）及长期方向；软仓现已开放 knowledge/*.md 专门存放跨世代实战攻略与避坑心得；原先膨胀到 5,300 行、逢怪必开阔地全速狂奔引尸潮的 reflex/* 与 lib/flee.js 已复位回极简轻量安全种子（perception/view.js 与全部 skills/* 完整保留），请让反射保持短小只做瞬时兜底，把路线、甩怪与探索交回高层和技能。",
  },
  {
    id: "pz-nav-combat-blend-078-2026-12-03",
    at: "2026-12-03",
    summary:
      "Bridge 0.7.8 修复了 peel_retreat 在小房间或二楼无威胁时因无法拉出 3 格直线位移而永久踱步的死锁，并在 60Hz 导航层加入了中距离平滑绕怪（室外遇 1.6~5.5 格僵尸自动弧线避让）及 onThreat（evade / fight_single / stop）同帧无缝内联防卫与续走（nav_head / nav_goto 默认 evade，进屋/贴物默认 stop；持趁手武器赶路可传 onThreat: \"fight_single\" 顺手敲掉落单怪再续走）。",
  },
  {
    id: "pz-route-a-079-2026-12-03",
    at: "2026-12-03",
    summary:
      "Bridge 0.7.9 收回了导航默认自动甩怪（保留 1.6~5.5 格平滑侧偏绕怪与小房间 peel_retreat 脱锁），并在 state.buildingRooms 提供当前建筑真实房间列表；当前运行在路线 A 模式，L1 肌肉技能已固化，大脑请专注策略与 knowledge/*.md 经验沉淀。",
  },
];

export class PzAdapter implements EnvironmentAdapter {
  readonly name = "project-zomboid";
  readonly syscalls = PZ_SYSCALLS;
  readonly manual = PZ_WORLD_MANUAL;
  readonly changelog = PZ_ENVIRONMENT_CHANGELOG;

  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly navLeaseMs: number;
  private readonly combatLeaseMs: number;
  private readonly renewMs: number;
  private readonly pollMs: number;
  private readonly clearPocketCalmMs: number;
  private readonly humanGuard: boolean;
  private readonly options: PzAdapterOptions;
  private landmarks: Landmark[] | null = null;
  private stopped = false;
  /** A release already on its way: a new order must not overtake it, or the bridge would drop the new order. */
  private pendingRelease: Promise<void> | null = null;

  constructor(options: PzAdapterOptions = {}) {
    this.options = options;
    this.baseUrl = (options.baseUrl ?? "http://127.0.0.1:18799").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 4000;
    this.navLeaseMs = options.navLeaseMs ?? 12000;
    this.combatLeaseMs = options.combatLeaseMs ?? 12000;
    this.renewMs = options.renewMs ?? 4000;
    this.pollMs = options.pollMs ?? 250;
    this.clearPocketCalmMs = options.clearPocketCalmMs ?? 1500;
    this.humanGuard = options.humanGuard ?? process.env.MYELIN_HUMAN_GUARD !== "false";
  }

  async raw(): Promise<RawSnapshot> {
    if (this.stopped) throw new PzBridgeError("adapter is stopped");
    const signal = new AbortController().signal;
    const responses = await Promise.all(
      OBSERVATION_ROUTES.map(async ([key, route]) => {
        const response = await this.request("GET", route, undefined, signal);
        if (response.status < 200 || response.status >= 300) {
          throw new PzBridgeError(`${route} answered HTTP ${response.status}: ${JSON.stringify(response.body).slice(0, 200)}`);
        }
        return [key, response.body] as const;
      }),
    );

    const data: Record<string, unknown> = {};
    for (const [key, body] of responses) data[key] = body;
    data.tick = Date.now();

    const control = asRecord(data.control);
    const seq = typeof control.frame === "number" ? control.frame : 0;
    return { t: Date.now(), seq, data: attachLandmarks(data, this.landmarkList(), {
      limit: this.options.landmarkLimit ?? 12,
      maxDist: this.options.landmarkMaxDist ?? 600,
    }) };
  }

  /** The map's landmarks, read from `objects.lua` at most once. A missing or unreadable file is an empty list. */
  private landmarkList(): Landmark[] {
    if (this.landmarks !== null) return this.landmarks;
    if (this.options.landmarks !== undefined) {
      this.landmarks = [...this.options.landmarks];
      return this.landmarks;
    }
    const path = this.options.objectsLuaPath;
    if (path === undefined) {
      this.landmarks = [];
      return this.landmarks;
    }
    try {
      this.landmarks = extractLandmarks(parseObjectsLua(readFileSync(path, "utf8")));
    } catch (error) {
      this.landmarks = [];
    }
    return this.landmarks;
  }

  async invoke(syscall: string, params: Record<string, unknown>, signal: AbortSignal): Promise<SyscallResult> {
    if (this.stopped) return { ok: false, error: "adapter is stopped" };
    let plan: { path: string; body: Record<string, unknown> };
    try {
      plan = this.plan(syscall, params);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }

    // An ongoing primitive keeps acting for seconds. By default the call waits for it (renewing the
    // bridge-side lease while it lives); `{ wait: false }` only hands the order over. A release that an
    // earlier order sent on its way goes first, so it cannot cancel this one at the bridge.
    if (plan.path === "/ctl/intent") {
      const pending = this.pendingRelease;
      if (pending !== null) await pending;
      if (signal.aborted) return { ok: false, error: "aborted" };
    }
    if (plan.path === "/ctl/intent" && params.wait !== false) return this.runIntent(plan, signal);

    try {
      return this.translate(await this.request("POST", plan.path, plan.body, signal));
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** The bridge's answer, as a syscall result: a refusal is reported, never thrown. */
  private translate(response: BridgeResponse): SyscallResult {
    if (response.status < 200 || response.status >= 300) {
      const detail = typeof response.body.error === "string" ? response.body.error : JSON.stringify(response.body).slice(0, 300);
      return { ok: false, error: `HTTP ${response.status}: ${detail}`, data: response.body };
    }
    if (response.body.ok === false) {
      const detail = typeof response.body.error === "string" ? response.body.error : "bridge refused the call";
      return { ok: false, error: detail, data: response.body };
    }
    return { ok: true, data: response.body };
  }

  /**
   * One sustained intent from start to release: send it with a lease, re-send the same body before the
   * lease lapses, watch `/ctl/state` until the body is free again, and read why it was released. An abort
   * releases the body immediately and answers `aborted` instead of leaving the character walking.
   */
  private async runIntent(
    plan: { path: string; body: Record<string, unknown> },
    signal: AbortSignal,
  ): Promise<SyscallResult> {
    if (signal.aborted) return { ok: false, error: "aborted" };
    const reasonOf = (): string =>
      typeof signal.reason === "string" && signal.reason.length > 0 ? signal.reason : "aborted";
    let released: Promise<void> | null = null;
    const release = (reason: string): Promise<void> => {
      if (released === null) released = this.releaseIntent(reason);
      return released;
    };
    const onAbort = (): void => {
      void release(reasonOf());
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      let accepted: BridgeResponse;
      try {
        accepted = await this.request("POST", plan.path, plan.body, signal);
      } catch (error) {
        if (signal.aborted) {
          await release(reasonOf());
          return { ok: false, error: "aborted" };
        }
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      const initial = this.translate(accepted);
      if (initial.ok !== true) return initial;
      if (accepted.body.accepted === false) {
        const note =
          typeof accepted.body.note === "string" && accepted.body.note.length > 0
            ? accepted.body.note
            : "the bridge did not take the order";
        return { ok: false, error: note, data: accepted.body };
      }

      let seq = typeof accepted.body.seq === "number" ? accepted.body.seq : null;
      let renewAt = Date.now() + this.renewMs;
      let pollFailures = 0;
      const isClearPocket = plan.body.kind === "combat" && plan.body.stance === "clear_pocket";
      let clearPocketCalmSince: number | null = null;

      for (;;) {
        await waitFor(this.pollMs, signal);
        if (signal.aborted) {
          await release(reasonOf());
          return { ok: false, error: "aborted" };
        }

        if (Date.now() >= renewAt) {
          renewAt = Date.now() + this.renewMs;
          try {
            const renewed = await this.request("POST", plan.path, plan.body, signal);
            if (renewed.status >= 200 && renewed.status < 300 && renewed.body.ok !== false && typeof renewed.body.seq === "number") {
              seq = renewed.body.seq;
            }
          } catch (error) {
            if (signal.aborted) {
              await release(reasonOf());
              return { ok: false, error: "aborted" };
            }
            // one lost renewal is not a lost order: the next one repeats the same body
          }
        }

        let state: BridgeResponse;
        try {
          state = await this.request("GET", "/ctl/state", undefined, signal);
        } catch (error) {
          if (signal.aborted) {
            await release(reasonOf());
            return { ok: false, error: "aborted" };
          }
          pollFailures += 1;
          if (pollFailures >= 3) return { ok: false, error: error instanceof Error ? error.message : String(error) };
          continue;
        }
        if (state.status < 200 || state.status >= 300 || state.body.ok === false) {
          pollFailures += 1;
          if (pollFailures >= 3) return { ok: false, error: `/ctl/state answered HTTP ${state.status}` };
          continue;
        }
        pollFailures = 0;

        const intent = state.body.intent === null || state.body.intent === undefined ? null : asRecord(state.body.intent);
        const stateSeq = typeof state.body.seq === "number" ? state.body.seq : null;
        const intentSeq = intent === null ? null : typeof intent.seq === "number" ? intent.seq : null;
        // an order of our own: the body still holds it, or an echo of an older seq that is already ours
        const ours = intent !== null && (intentSeq === null || seq === null || intentSeq <= seq);
        if (ours) {
          if (isClearPocket) {
            const combat = asRecord(state.body.combat);
            // Combat.java only enters phase="idle" when !engaged (no target within engageRange/prone range),
            // even if pocket.standing > 0 for an out-of-range zombie between 9..15 tiles.
            const idle = combat.phaseName === "idle" && combat.fused !== true;
            if (idle) {
              const now = Date.now();
              if (clearPocketCalmSince === null) clearPocketCalmSince = now;
              if (now - clearPocketCalmSince >= this.clearPocketCalmMs) {
                await release("calm");
                return { ok: true, data: { reason: "calm", seq: stateSeq } };
              }
            } else {
              clearPocketCalmSince = null;
            }
          }
          continue;
        }

        const releaseInfo = asRecord(state.body.lastRelease);
        const reason =
          typeof releaseInfo.reason === "string" && releaseInfo.reason.length > 0
            ? releaseInfo.reason
            : intent === null
              ? ""
              : "superseded";
        const data = { reason, seq: stateSeq };
        if (INTENT_DONE_REASONS.has(reason)) return { ok: true, data };
        return { ok: false, error: reason === "" ? "intent_lost" : reason, data };
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** Let go of the body right away. A release that cannot be sent is not a failed call. */
  private releaseIntent(reason: string): Promise<void> {
    if (this.pendingRelease !== null) return this.pendingRelease;
    const pending = this.sendRelease(reason);
    this.pendingRelease = pending;
    void pending.finally(() => {
      if (this.pendingRelease === pending) this.pendingRelease = null;
    });
    return pending;
  }

  private async sendRelease(reason: string): Promise<void> {
    try {
      await this.request("POST", "/ctl/release", { reason }, new AbortController().signal);
    } catch (error) {
      // the bridge is gone or the release raced a natural finish; nothing else to do
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }

  // ---- the world outside the frame: health, logout, a brand-new save ----------------------------------------------

  /** The bridge's own view of the session (not the character): what a scene rule and a respawn need. */
  async health(): Promise<{ ok: boolean; inGame: boolean; gameState: string | null; playerDead: boolean; zombieKills: number }> {
    const reply = await this.request("GET", "/health", undefined, new AbortController().signal);
    if (reply.status < 200 || reply.status >= 300) throw new PzBridgeError(`/health answered HTTP ${reply.status}`);
    return {
      ok: reply.body.ok !== false,
      inGame: reply.body.inGame === true,
      gameState: typeof reply.body.gameState === "string" ? reply.body.gameState : null,
      playerDead: reply.body.playerDead === true,
      zombieKills: typeof reply.body.zombieKills === "number" ? reply.body.zombieKills : 0,
    };
  }

  /** Leave the world and wait until the game is really out of `IngameState` (the exit itself takes ~20 s). */
  async safeLogout(_reason: string, timeoutMs = 60_000): Promise<{ ok: boolean; finalState?: string }> {
    const reply = await this.request("POST", "/action/safe_logout", {}, new AbortController().signal);
    if (reply.status < 200 || reply.status >= 300 || reply.body.ok === false) {
      return { ok: false, finalState: typeof reply.body.error === "string" ? reply.body.error : `HTTP ${reply.status}` };
    }
    const deadline = Date.now() + timeoutMs;
    let lastState: string | undefined;
    while (Date.now() < deadline) {
      try {
        const health = await this.health();
        lastState = health.gameState ?? "not-in-game";
        if (health.gameState !== "IngameState" || !health.inGame) {
          return { ok: true, finalState: health.gameState ?? "not-in-game" };
        }
      } catch {
        // PZ main thread can freeze for 5-15 s while saving/exiting, causing /health timeouts; keep polling until deadline.
      }
      await new Promise<void>((done) => setTimeout(done, 1_000));
    }
    try {
      const last = await this.health();
      if (last.gameState !== "IngameState" || !last.inGame) {
        return { ok: true, finalState: last.gameState ?? "not-in-game" };
      }
      return { ok: false, finalState: last.gameState ?? "unknown" };
    } catch {
      return { ok: false, finalState: lastState ?? "timeout" };
    }
  }

  /** A brand-new single-player save, generated by the game itself. */
  async newSingleplayer(request: { saveName: string; preset?: string }): Promise<{ ok: boolean; note?: string }> {
    const body: Record<string, unknown> = { saveName: request.saveName };
    if (request.preset !== undefined) body.preset = request.preset;
    const reply = await this.request("POST", "/debug/new_singleplayer", body, new AbortController().signal);
    if (reply.status < 200 || reply.status >= 300 || reply.body.ok === false) {
      return { ok: false, note: typeof reply.body.error === "string" ? reply.body.error : `HTTP ${reply.status}` };
    }
    return { ok: true, note: typeof reply.body.note === "string" ? reply.body.note : undefined };
  }

  /** Click past the loading screen; `still_loading` is a retry, everybody else is a real refusal. */
  async clickToStart(): Promise<{ ok: boolean; stillLoading?: boolean; note?: string }> {
    try {
      const reply = await this.request("POST", "/debug/click_to_start", {}, new AbortController().signal, 15_000);
      if (reply.status < 200 || reply.status >= 300 || reply.body.ok === false) {
        const note = typeof reply.body.error === "string" ? reply.body.error : `HTTP ${reply.status}`;
        return { ok: false, stillLoading: /still[-_ ]loading/i.test(note), note };
      }
      return { ok: true, note: typeof reply.body.note === "string" ? reply.body.note : undefined };
    } catch (error) {
      const note = error instanceof Error ? error.message : String(error);
      return { ok: false, stillLoading: true, note };
    }
  }

  /** Skip past the Terms of Service screen when the game boots into `TermsOfServiceState`. */
  async skipTos(): Promise<{ ok: boolean; note?: string }> {
    const reply = await this.request("POST", "/debug/skip_tos", {}, new AbortController().signal);
    if (reply.status < 200 || reply.status >= 300 || reply.body.ok === false) {
      return { ok: false, note: typeof reply.body.error === "string" ? reply.body.error : `HTTP ${reply.status}` };
    }
    return { ok: true, note: typeof reply.body.note === "string" ? reply.body.note : undefined };
  }

  private plan(syscall: string, params: Record<string, unknown>): { path: string; body: Record<string, unknown> } {
    switch (syscall) {
      case "nav_goto":
        return this.navOrder("goto", {
          x: requireNumber(params, "x"),
          y: requireNumber(params, "y"),
          ...(params.z === undefined ? {} : { z: requireNumber(params, "z") }),
        }, params);
      case "nav_head":
        return this.navOrder("head", {
          dir: normalizeCompassDir(requireString(params, "dir")),
          dist: requireNumber(params, "dist"),
        }, params);
      case "nav_approach":
        return this.navOrder("approach", {
          x: requireNumber(params, "x"),
          y: requireNumber(params, "y"),
          ...(params.z === undefined ? {} : { z: requireNumber(params, "z") }),
        }, params);
      case "nav_room":
        return this.navOrder("go_room", pick(params, ["roomName", "roomDefId", "buildingDefId", "z"]), params);
      case "nav_enter":
        return this.navOrder(
          "enter_building",
          params.buildingDefId === undefined
            ? { x: requireNumber(params, "x"), y: requireNumber(params, "y") }
            : { buildingDefId: requireNumber(params, "buildingDefId") },
          params,
        );
      case "combat_stance": {
        const combatParams = asRecord(params.params);
        const normalizedParams: Record<string, unknown> =
          combatParams && typeof combatParams.dir === "string"
            ? { ...combatParams, dir: normalizeCompassDir(combatParams.dir) }
            : { ...combatParams };
        if (normalizedParams.humanGuard === undefined) {
          if (params.humanGuard !== undefined) normalizedParams.humanGuard = params.humanGuard;
          else if (!this.humanGuard) normalizedParams.humanGuard = false;
        }
        return {
          path: "/ctl/intent",
          body: {
            kind: "combat",
            stance: requireString(params, "stance"),
            anchor: asRecord(params.anchor),
            params: normalizedParams,
            ttlMs: typeof params.ttlMs === "number" ? params.ttlMs : this.combatLeaseMs,
          },
        };
      }
      case "door_toggle":
        return { path: "/action/door_toggle", body: params };
      case "climb_window":
        return { path: "/action/climb_window", body: params };
      case "transfer_item":
        return { path: "/action/transfer_item", body: params };
      case "wear_item":
        return { path: "/action/wear_item", body: params };
      case "equip_weapon":
        return { path: "/action/equip_weapon", body: params };
      case "bandage":
        return { path: "/action/bandage", body: params };
      case "interact_menu":
        return { path: "/interact/options", body: params };
      case "interact_invoke":
        return { path: "/interact/invoke", body: params };
      case "sleep":
        return { path: "/action/sleep", body: params };
      case "ui_action":
        return { path: "/ui/action", body: params };
      case "release_body":
        return {
          path: "/ctl/release",
          body: { reason: typeof params.reason === "string" ? params.reason : "release_requested" },
        };
      default:
        throw new PzBridgeError(`unknown syscall: ${syscall}`);
    }
  }

  private navOrder(
    stance: string,
    anchor: Record<string, unknown>,
    params: Record<string, unknown>,
  ): { path: string; body: Record<string, unknown> } {
    const orderParams = pick(params, NAV_PARAM_KEYS);
    if (params.standoff !== undefined) orderParams.standoff = params.standoff;
    if (orderParams.humanGuard === undefined && !this.humanGuard) {
      orderParams.humanGuard = false;
    }
    return {
      path: "/ctl/intent",
      body: {
        kind: "navigate",
        stance,
        anchor,
        params: orderParams,
        ttlMs: typeof params.ttlMs === "number" ? params.ttlMs : this.navLeaseMs,
      },
    };
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    body: Record<string, unknown> | undefined,
    signal: AbortSignal,
    timeoutMs = this.timeoutMs,
  ): Promise<BridgeResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new PzBridgeError(`${method} ${path} timed out after ${timeoutMs} ms`)), timeoutMs);
    const forwardAbort = (): void => controller.abort(signal.reason);
    if (signal.aborted) forwardAbort();
    else signal.addEventListener("abort", forwardAbort, { once: true });

    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      let parsed: unknown = {};
      if (text.trim().length > 0) {
        try {
          parsed = JSON.parse(text);
        } catch (error) {
          throw new PzBridgeError(`${method} ${path} returned non-JSON: ${text.slice(0, 120)}`);
        }
      }
      return { status: response.status, body: asRecord(parsed) };
    } catch (error) {
      if (error instanceof PzBridgeError) throw error;
      if (controller.signal.aborted) {
        throw new PzBridgeError(`${method} ${path} aborted or timed out after ${timeoutMs} ms`);
      }
      throw new PzBridgeError(`${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", forwardAbort);
    }
  }
}
