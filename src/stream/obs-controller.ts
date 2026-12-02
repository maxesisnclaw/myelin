/**
 * The OBS side of the stream: a small obs-websocket v5 client (Bun's own WebSocket and node:crypto, no package)
 * that keeps the program scene on whatever the game is actually showing.
 *
 * The rule is one line and it is deliberately paranoid: the game scene is on air only when the bridge says the
 * character stands in a live single-player world and no death countdown is running. Everything else — the main
 * menu, a loading screen, a dead character, an unreachable bridge — is the standby page. OBS being off or
 * refusing a request never throws into the runtime; the client reconnects with backoff and re-applies the rule
 * as soon as it is identified again.
 */
import { createHash } from "node:crypto";

export interface ObsConfig {
  /** `ws://host:port`; null = the controller is off. */
  url: string | null;
  password: string | null;
  sceneAi: string;
  sceneStandby: string;
}

export function loadObsConfig(read: (key: string) => string | undefined): ObsConfig {
  const text = (key: string, fallback: string | null): string | null => {
    const value = read(key)?.trim();
    return value ? value : fallback;
  };
  return {
    url: text("MYELIN_OBS_URL", text("OBS_WS_URL", null)),
    password: text("MYELIN_OBS_PASSWORD", text("OBS_WS_PASSWORD", null)),
    sceneAi: text("MYELIN_OBS_SCENE_AI", "PZ-AI-Live")!,
    sceneStandby: text("MYELIN_OBS_SCENE_STANDBY", "PZ-Standby")!,
  };
}

/** What the bridge says about the world right now, in the terms the scene rule needs. */
export interface SceneInput {
  /** The bridge answered and the game reports `IngameState`. */
  inGame: boolean;
  /** `playerDead === true`: the character is gone even though the game still reports in-game. */
  playerDead: boolean;
  /** The generation cycle is between lives (countdown or respawn in flight). */
  countdown: boolean;
  /** The raw `gameState` string, for the status page only. */
  gameState: string | null;
}

export type SceneKind = "ai" | "standby";

/** The one rule that decides what the audience may see. */
export function sceneKindFor(input: SceneInput | null): SceneKind {
  if (input === null) return "standby";
  if (!input.inGame || input.playerDead || input.countdown) return "standby";
  return "ai";
}

export function sceneNameFor(kind: SceneKind, config: Pick<ObsConfig, "sceneAi" | "sceneStandby">): string {
  return kind === "ai" ? config.sceneAi : config.sceneStandby;
}

/** obs-websocket 5.x: `secret = b64(sha256(password + salt))`, `auth = b64(sha256(secret + challenge))`. */
export function obsAuthString(password: string, salt: string, challenge: string): string {
  const secret = createHash("sha256").update(password + salt).digest("base64");
  return createHash("sha256").update(secret + challenge).digest("base64");
}

export interface ObsReply {
  ok: boolean;
  code: number;
  comment?: string;
  data?: Record<string, unknown>;
}

export interface ObsStreamStatus extends ObsReply {
  active?: boolean;
  reconnecting?: boolean;
  timecode?: string | null;
}

export interface ObsStatus {
  enabled: boolean;
  connected: boolean;
  currentScene: string | null;
  targetScene: string | null;
  gameState: string | null;
  lastError: string | null;
}

export interface SocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface ObsDeps {
  config: ObsConfig;
  log?: (event: string, data?: Record<string, unknown>) => void;
  /** Tests substitute a socket; the default opens a real `obswebsocket.json` WebSocket. */
  createSocket?: (url: string) => SocketLike;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  requestTimeoutMs?: number;
  retryAfterFailureMs?: number;
  now?: () => number;
}

const RPC_VERSION = 1;
/** Subscription bit for the Scenes category: CurrentProgramSceneChanged. */
const EVENT_SUBSCRIPTION_SCENES = 1 << 2;

interface Pending {
  resolve: (reply: ObsReply) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class ObsController {
  private readonly config: ObsConfig;
  private readonly log: (event: string, data?: Record<string, unknown>) => void;
  private readonly createSocket: (url: string) => SocketLike;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly requestTimeoutMs: number;
  private readonly retryAfterFailureMs: number;
  private readonly now: () => number;

  private socket: SocketLike | null = null;
  private identified = false;
  private stopped = false;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pending = new Map<string, Pending>();
  private nextRequest = 1;
  private loggedDown = false;

  private input: SceneInput | null = null;
  private current: string | null = null;
  private inFlight = new Set<string>();
  private failed: { scene: string; at: number } | null = null;
  private lastError: string | null = null;
  /** Every scene change that was actually sent, for the status page and the soak report (never the log). */
  readonly sent: string[] = [];

  constructor(deps: ObsDeps) {
    this.config = deps.config;
    this.log = deps.log ?? (() => undefined);
    this.createSocket = deps.createSocket ?? ((url) => new WebSocket(url, "obswebsocket.json") as unknown as SocketLike);
    this.backoffBaseMs = deps.backoffBaseMs ?? 1_000;
    this.backoffMaxMs = deps.backoffMaxMs ?? 30_000;
    this.requestTimeoutMs = deps.requestTimeoutMs ?? 5_000;
    this.retryAfterFailureMs = deps.retryAfterFailureMs ?? 5_000;
    this.now = deps.now ?? (() => Date.now());
  }

  get enabled(): boolean {
    return this.config.url !== null;
  }

  status(): ObsStatus {
    return {
      enabled: this.enabled,
      connected: this.identified,
      currentScene: this.current,
      targetScene: this.targetScene(),
      gameState: this.input?.gameState ?? null,
      lastError: this.lastError,
    };
  }

  /** Called whenever the game's state changes; cheap, never throws, never waits for OBS. */
  update(input: SceneInput): void {
    this.input = input;
    this.apply();
  }

  /** The scene that should be on air right now. Before the first update it is standby. */
  targetScene(): string {
    return sceneNameFor(sceneKindFor(this.input), this.config);
  }

  // ---- transport ---------------------------------------------------------------------------------------------------

  start(): void {
    if (!this.enabled || this.socket !== null || this.stopped) return;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    for (const timer of [this.reconnectTimer, this.retryTimer]) if (timer !== null) clearTimeout(timer);
    this.reconnectTimer = null;
    this.retryTimer = null;
    this.teardown();
  }

  /** One obs-websocket request; resolves even when OBS is away (`ok: false`), so callers never hang. */
  call(type: string, data: Record<string, unknown> = {}, timeoutMs = this.requestTimeoutMs): Promise<ObsReply> {
    const socket = this.socket;
    if (socket === null || !this.identified) return Promise.resolve({ ok: false, code: 0, comment: "not connected" });
    return new Promise<ObsReply>((resolve) => {
      const id = `myelin-${this.nextRequest++}`;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, code: 0, comment: "timeout" });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      try {
        socket.send(JSON.stringify({ op: 6, d: { requestType: type, requestId: id, requestData: data } }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, code: 0, comment: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  // ---- scene -------------------------------------------------------------------------------------------------------

  async setScene(scene: string): Promise<ObsReply> {
    return await this.switchTo(scene);
  }

  /** Point a browser source at an absolute URL; `overlay: true` keeps OBS from trimming the value. */
  async setBrowserSourceUrl(inputName: string, url: string): Promise<ObsReply> {
    return await this.call("SetInputSettings", { inputName, inputSettings: { url }, overlay: true });
  }

  async getInputSettings(inputName: string): Promise<ObsReply> {
    return await this.call("GetInputSettings", { inputName });
  }

  /** The browser source's own cache-busting button: it reloads the page, exactly like the OBS UI does. */
  async refreshBrowserSource(inputName: string): Promise<ObsReply> {
    return await this.call("PressInputPropertiesButton", { inputName, propertyName: "refreshnocache" });
  }

  /** A real frame from a live program source, written where OBS can reach it. */
  async saveScreenshot(sourceName: string, imageFilePath: string): Promise<ObsReply> {
    return await this.call(
      "SaveSourceScreenshot",
      { sourceName, imageFormat: "png", imageFilePath, imageWidth: 1920, imageHeight: 1080 },
      15_000,
    );
  }

  async getSceneList(): Promise<ObsReply> {
    return await this.call("GetSceneList");
  }

  async getCurrentProgramScene(): Promise<ObsReply> {
    return await this.call("GetCurrentProgramScene");
  }

  async getInputMute(inputName: string): Promise<ObsReply> {
    return await this.call("GetInputMute", { inputName });
  }

  async getInputVolume(inputName: string): Promise<ObsReply> {
    return await this.call("GetInputVolume", { inputName });
  }

  async getStreamStatus(): Promise<ObsStreamStatus> {
    const reply = await this.call("GetStreamStatus");
    if (!reply.ok) return reply;
    const data = reply.data ?? {};
    return {
      ...reply,
      active: data.outputActive === true,
      reconnecting: data.outputReconnecting === true,
      timecode: typeof data.outputTimecode === "string" ? data.outputTimecode : null,
    };
  }

  /** obs-websocket v5 `SetStreamServiceSettings` for the RTMP endpoint Livehime hands over. */
  async setCustomRtmpStream(server: string, key: string): Promise<ObsReply> {
    return await this.call("SetStreamServiceSettings", {
      streamServiceType: "rtmp_custom",
      streamServiceSettings: { server, key },
    });
  }

  async startStream(): Promise<ObsReply> {
    return await this.call("StartStream", {}, 30_000);
  }

  async stopStream(): Promise<ObsReply> {
    return await this.call("StopStream", {}, 30_000);
  }

  // ---- connection --------------------------------------------------------------------------------------------------

  private connect(): void {
    if (this.stopped || this.config.url === null) return;
    let socket: SocketLike;
    try {
      socket = this.createSocket(this.config.url);
    } catch (error) {
      this.markDown(`cannot open ${this.config.url}: ${error instanceof Error ? error.message : String(error)}`);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onmessage = (event) => this.onMessage(socket, event.data);
    socket.onerror = () => undefined; // the close that follows carries the news
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.teardown();
      this.markDown("connection closed");
      this.scheduleReconnect();
    };
  }

  private teardown(): void {
    const socket = this.socket;
    this.socket = null;
    this.identified = false;
    this.current = null;
    this.inFlight.clear();
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, code: 0, comment: "connection lost" });
      this.pending.delete(id);
    }
    if (socket !== null) {
      socket.onmessage = socket.onclose = socket.onerror = socket.onopen = null;
      try {
        socket.close();
      } catch {
        // already gone
      }
    }
  }

  private markDown(why: string): void {
    this.lastError = why;
    if (this.loggedDown) return;
    this.loggedDown = true;
    this.log("obs_unavailable", { why });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    const delay = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** this.attempt);
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private onMessage(socket: SocketLike, raw: unknown): void {
    if (this.socket !== socket) return;
    let message: { op: number; d: Record<string, any> };
    try {
      message = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw as ArrayBuffer));
    } catch {
      return;
    }
    switch (message.op) {
      case 0: {
        const identify: Record<string, unknown> = {
          rpcVersion: Math.min(RPC_VERSION, Number(message.d.rpcVersion ?? RPC_VERSION)),
          eventSubscriptions: EVENT_SUBSCRIPTION_SCENES,
        };
        const auth = message.d.authentication as { challenge: string; salt: string } | undefined;
        if (auth !== undefined) {
          if (this.config.password === null || this.config.password === "") {
            this.markDown("OBS asks for a password and none is configured");
            this.teardown();
            this.scheduleReconnect();
            return;
          }
          identify.authentication = obsAuthString(this.config.password, auth.salt, auth.challenge);
        }
        socket.send(JSON.stringify({ op: 1, d: identify }));
        return;
      }
      case 2: {
        this.identified = true;
        this.attempt = 0;
        this.lastError = null;
        if (this.loggedDown) this.log("obs_connected", {});
        this.loggedDown = false;
        void this.call("GetCurrentProgramScene").then((reply) => {
          if (reply.ok && typeof reply.data?.currentProgramSceneName === "string") {
            this.current = reply.data.currentProgramSceneName;
          }
          this.apply();
        });
        return;
      }
      case 5: {
        if (message.d.eventType === "CurrentProgramSceneChanged" && typeof message.d.eventData?.sceneName === "string") {
          this.current = message.d.eventData.sceneName;
          this.apply();
        }
        return;
      }
      case 7: {
        const pending = this.pending.get(String(message.d.requestId));
        if (pending === undefined) return;
        this.pending.delete(String(message.d.requestId));
        clearTimeout(pending.timer);
        const status = (message.d.requestStatus ?? {}) as { result?: boolean; code?: number; comment?: string };
        pending.resolve({ ok: status.result === true, code: status.code ?? 0, comment: status.comment, data: message.d.responseData });
        return;
      }
      default:
    }
  }

  /** Bring OBS to the wanted scene unless it is already there, in flight, or was just refused. */
  private apply(): void {
    if (!this.identified) return;
    // a controller that has not been told anything about the world must not change the program:
    // a second process (a probe, a screenshot) must never flip the live scene on its way in
    if (this.input === null) return;
    const target = this.targetScene();
    if (this.current === target || this.inFlight.has(target)) return;
    if (this.failed !== null && this.failed.scene === target && this.now() - this.failed.at < this.retryAfterFailureMs) {
      if (this.retryTimer === null) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          this.apply();
        }, this.retryAfterFailureMs);
      }
      return;
    }
    void this.switchTo(target).then((reply) => {
      if (!reply.ok) {
        this.failed = { scene: target, at: this.now() };
        this.lastError = `scene ${target}: ${reply.comment ?? `code ${reply.code}`}`;
        this.log("obs_scene_refused", { scene: target, code: reply.code, comment: reply.comment });
        this.apply();
      }
    });
  }

  private async switchTo(scene: string): Promise<ObsReply> {
    this.inFlight.add(scene);
    this.sent.push(scene);
    const reply = await this.call("SetCurrentProgramScene", { sceneName: scene });
    this.inFlight.delete(scene);
    if (reply.ok) {
      this.current = scene;
      this.failed = null;
      if (this.targetScene() !== scene) this.apply();
    }
    return reply;
  }
}
