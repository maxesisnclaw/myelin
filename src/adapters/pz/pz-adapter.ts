/**
 * Project Zomboid, as a thin raw adapter. It fetches the bridge's observations and forwards atomic
 * primitives. No tactics, no trimming, no opinions about the game live here — that is the soft layer's job.
 */
import type { EnvironmentAdapter, RawSnapshot, SyscallResult, SyscallSpec } from "../../core/adapter";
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
  /** Landmarks known ahead of time (tests, or a map loaded once at boot). */
  landmarks?: readonly Landmark[];
  /** Path to the map's `objects.lua`; read once on the first snapshot, never per tick. */
  objectsLuaPath?: string;
  /** How many nearby landmarks hang on `raw().data.landmarks`. */
  landmarkLimit?: number;
  /** Ignore landmarks farther than this many tiles. */
  landmarkMaxDist?: number;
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
] as const;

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

const spec = (name: string, description: string, paramsSchema: Record<string, unknown>): SyscallSpec => ({
  name,
  description,
  paramsSchema,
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
  spec("nav_goto", "Navigate to a tile, through doors and stairs where the navigator allows.", { ...pointSchema }),
  spec("nav_head", "Walk in a compass direction for a distance.", {
    type: "object",
    properties: { dir: { type: "string" }, dist: { type: "number" } },
    required: ["dir", "dist"],
  }),
  spec("nav_approach", "Approach an object or container and stop at arm's length.", pointSchema),
  spec("nav_room", "Navigate to a named or defined room.", {
    type: "object",
    properties: {
      roomName: { type: "string" },
      roomDefId: { type: "number" },
      buildingDefId: { type: "number" },
      z: { type: "number" },
    },
  }),
  spec("nav_enter", "Enter a building by definition id or by a tile inside it.", {
    type: "object",
    properties: { buildingDefId: { type: "number" }, x: { type: "number" }, y: { type: "number" } },
  }),
  spec("combat_stance", "Hold a combat stance such as clear_pocket, peel_retreat or hold_doorway.", {
    type: "object",
    properties: {
      stance: { type: "string" },
      anchor: { type: "object" },
      params: { type: "object" },
    },
    required: ["stance"],
  }),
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
  spec("release_body", "Drop the cerebellum's hold on the body at once.", {
    type: "object",
    properties: { reason: { type: "string" } },
  }),
];

export class PzAdapter implements EnvironmentAdapter {
  readonly name = "project-zomboid";
  readonly syscalls = PZ_SYSCALLS;
  readonly manual = PZ_WORLD_MANUAL;

  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly navLeaseMs: number;
  private readonly combatLeaseMs: number;
  private readonly options: PzAdapterOptions;
  private landmarks: Landmark[] | null = null;
  private stopped = false;

  constructor(options: PzAdapterOptions = {}) {
    this.options = options;
    this.baseUrl = (options.baseUrl ?? "http://127.0.0.1:18799").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 4000;
    this.navLeaseMs = options.navLeaseMs ?? 12000;
    this.combatLeaseMs = options.combatLeaseMs ?? 400;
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
      limit: this.options.landmarkLimit ?? 6,
      maxDist: this.options.landmarkMaxDist ?? 400,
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

    try {
      const response = await this.request("POST", plan.path, plan.body, signal);
      if (response.status < 200 || response.status >= 300) {
        const detail = typeof response.body.error === "string" ? response.body.error : JSON.stringify(response.body).slice(0, 300);
        return { ok: false, error: `HTTP ${response.status}: ${detail}`, data: response.body };
      }
      if (response.body.ok === false) {
        const detail = typeof response.body.error === "string" ? response.body.error : "bridge refused the call";
        return { ok: false, error: detail, data: response.body };
      }
      return { ok: true, data: response.body };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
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
    while (Date.now() < deadline) {
      const health = await this.health();
      if (health.gameState !== "IngameState" || !health.inGame) return { ok: true, finalState: health.gameState ?? "not-in-game" };
      await new Promise<void>((done) => setTimeout(done, 1_000));
    }
    const last = await this.health();
    return { ok: false, finalState: last.gameState ?? "unknown" };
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
    const reply = await this.request("POST", "/debug/click_to_start", {}, new AbortController().signal);
    if (reply.status < 200 || reply.status >= 300 || reply.body.ok === false) {
      const note = typeof reply.body.error === "string" ? reply.body.error : `HTTP ${reply.status}`;
      return { ok: false, stillLoading: /still[-_ ]loading/i.test(note), note };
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
          dir: requireString(params, "dir"),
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
      case "combat_stance":
        return {
          path: "/ctl/intent",
          body: {
            kind: "combat",
            stance: requireString(params, "stance"),
            anchor: asRecord(params.anchor),
            params: asRecord(params.params),
            ttlMs: typeof params.ttlMs === "number" ? params.ttlMs : this.combatLeaseMs,
          },
        };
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
      case "interact_invoke":
        return { path: "/interact/invoke", body: params };
      case "sleep":
        return { path: "/action/sleep", body: params };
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
  ): Promise<BridgeResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new PzBridgeError(`${method} ${path} timed out after ${this.timeoutMs} ms`)), this.timeoutMs);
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
        throw new PzBridgeError(`${method} ${path} aborted or timed out after ${this.timeoutMs} ms`);
      }
      throw new PzBridgeError(`${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", forwardAbort);
    }
  }
}
