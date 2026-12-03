/**
 * Bilibili Livehime's OBS-plugin channel, and the link that keeps the RTMP stream up through it.
 *
 * Livehime runs elevated and creates the named pipe with the default DACL, so a medium-integrity process can read
 * it but never write. The way in is the role mutex: whoever creates `{245FDFA3-…}` listens, whoever finds it
 * exists connects. Our daemon starts first and listens; the elevated Livehime connects down to us. Each frame is
 * `[size][type][base::Pickle]`; a `0x68` asked of Livehime comes back as a `0x69` carrying the RTMP server and
 * key, and a `0x6a` is Livehime asking OBS to stop.
 *
 * Everything here fails soft: an OBS or Livehime that is away is a status line, never an exception into the loop.
 */
import { createHash } from "node:crypto";
import net from "node:net";

export const LIVEHIME_IPC_PIPE = "\\\\.\\pipe\\livehime_obs_plugin_ipc_channel";
export const LIVEHIME_IPC_MUTEX = "{245FDFA3-3016-47A6-9814-64DEE01DC36A}";
export const MAX_FRAME_SIZE = 0x100000;

export enum LivehimeMsg {
  LivehimeToObs = 0x65,
  ObsToLivehimeAck = 0x66,
  Bothway = 0x67,
  ObsRequestStartLive = 0x68,
  LivehimeStartStreaming = 0x69,
  LivehimeStopStreaming = 0x6a,
  BothwayAck = 0x6b,
}

export interface StreamAddr {
  server: string;
  key: string;
}

/** One decoded frame: the message type and the Pickle body after its own header. */
export interface LivehimeFrame {
  type: number;
  pickle: Buffer;
}

export interface LivehimeConfig {
  enabled: boolean;
  pipe: string;
}

export function loadLivehimeConfig(read: (key: string) => string | undefined): LivehimeConfig {
  const enabled = (read("MYELIN_LIVEHIME_IPC") ?? read("PZ_LIVEHIME_IPC") ?? "").trim().toLowerCase();
  const pipe = read("MYELIN_LIVEHIME_PIPE")?.trim() || read("PZ_LIVEHIME_PIPE")?.trim() || LIVEHIME_IPC_PIPE;
  return { enabled: enabled === "true" || enabled === "1", pipe };
}

const align4 = (value: number): number => (value + 3) & ~3;

/** `base::Pickle` of UTF-8 strings: `[payloadSize][len][bytes][pad]…`, the body padded to 4 bytes. */
export function encodePickle(strings: string[]): Buffer {
  const parts = strings.map((value) => Buffer.from(value, "utf8"));
  let payloadSize = 0;
  for (const bytes of parts) payloadSize += 4 + align4(bytes.length);
  const buffer = Buffer.alloc(4 + payloadSize);
  buffer.writeUInt32LE(payloadSize, 0);
  let offset = 4;
  for (const bytes of parts) {
    buffer.writeUInt32LE(bytes.length, offset);
    offset += 4;
    bytes.copy(buffer, offset);
    offset += align4(bytes.length);
  }
  return buffer;
}

export function decodePickle(pickle: Buffer, count: number): string[] {
  const out: string[] = [];
  let offset = 0;
  for (let index = 0; index < count; index++) {
    if (offset + 4 > pickle.length) throw new Error(`pickle truncated at string ${index}`);
    const length = pickle.readInt32LE(offset);
    offset += 4;
    if (length < 0 || offset + length > pickle.length) throw new Error(`pickle string ${index} out of range`);
    out.push(pickle.subarray(offset, offset + length).toString("utf8"));
    offset += align4(length);
  }
  return out;
}

/** `[frameSize][type][Pickle]`; a Buffer payload is taken as an already-built Pickle. */
export function encodeFrame(type: number, payload: string[] | Buffer = []): Buffer {
  const pickle = Buffer.isBuffer(payload) ? payload : encodePickle(payload);
  const frameSize = 4 + pickle.length;
  if (frameSize < 4 || frameSize > MAX_FRAME_SIZE) throw new RangeError(`invalid frame size ${frameSize}`);
  const frame = Buffer.allocUnsafe(4 + frameSize);
  frame.writeUInt32LE(frameSize, 0);
  frame.writeUInt32LE(type >>> 0, 4);
  pickle.copy(frame, 8);
  return frame;
}

/** Reassembles the byte stream; an illegal frame size is fatal to the link, exactly as it is in Livehime. */
export class LivehimeParser {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): LivehimeFrame[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: LivehimeFrame[] = [];
    while (this.buffer.length >= 4) {
      const frameSize = this.buffer.readUInt32LE(0);
      if (frameSize < 4 || frameSize > MAX_FRAME_SIZE) throw new Error(`bad frame size ${frameSize}`);
      if (this.buffer.length < 4 + frameSize) break;
      const type = this.buffer.readUInt32LE(4);
      const body = this.buffer.subarray(8, 4 + frameSize);
      this.buffer = this.buffer.subarray(4 + frameSize);
      if (body.length < 4) throw new Error(`pickle header too short: ${body.length}`);
      const payloadSize = body.readUInt32LE(0);
      const headerSize = body.length - payloadSize;
      if (headerSize < 4 || (headerSize & 3) !== 0) throw new Error(`bad pickle sizes raw=${body.length} payload=${payloadSize}`);
      frames.push({ type, pickle: body.subarray(headerSize, headerSize + payloadSize) });
    }
    return frames;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}

export function parseStreamAddr(pickle: Buffer): StreamAddr {
  const [server, key] = decodePickle(pickle, 2);
  return { server: server ?? "", key: key ?? "" };
}

// ---- role mutex ---------------------------------------------------------------------------------------------------

export type MutexVerdict = "acquired" | "exists" | "unavailable";

export interface MutexPort {
  acquire(name: string): MutexVerdict | Promise<MutexVerdict>;
  release(): void;
}

const ERROR_ALREADY_EXISTS = 183;

async function windowsMutex(): Promise<MutexPort | null> {
  if (process.platform !== "win32") return null;
  try {
    const { dlopen, FFIType } = await import("bun:ffi");
    const kernel32 = dlopen("kernel32.dll", {
      CreateMutexW: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.ptr },
      GetLastError: { args: [], returns: FFIType.u32 },
      SetLastError: { args: [FFIType.u32], returns: FFIType.void },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    let handle: unknown = null;
    return {
      acquire(name) {
        try {
          const nameBuffer = Buffer.from(`${name}\0`, "utf16le");
          kernel32.symbols.SetLastError(0);
          const created = kernel32.symbols.CreateMutexW(null, 0, nameBuffer);
          const lastError = kernel32.symbols.GetLastError();
          if (!created) return "unavailable";
          handle = created;
          return lastError === ERROR_ALREADY_EXISTS ? "exists" : "acquired";
        } catch {
          return "unavailable";
        }
      },
      release() {
        if (handle === null) return;
        try {
          kernel32.symbols.CloseHandle(handle as never);
        } catch {
          // the process is going away anyway
        }
        handle = null;
      },
    };
  } catch {
    return null;
  }
}

let defaultMutexPromise: Promise<MutexPort | null> | null = null;

export function defaultMutex(): Promise<MutexPort | null> {
  defaultMutexPromise ??= windowsMutex();
  return defaultMutexPromise;
}

// ---- the channel --------------------------------------------------------------------------------------------------

export interface LivehimeStatus {
  enabled: boolean;
  role: "server" | "client" | "idle";
  connected: boolean;
  lastAddr: StreamAddr | null;
  lastError: string | null;
  lastPingMs: number | null;
}

export interface LivehimeOptions {
  enabled?: boolean;
  pipe?: string;
  mutexName?: string;
  /** Tests substitute these; `null` = no role negotiation available. */
  mutex?: MutexPort | null;
  connect?: (path: string) => net.Socket;
  listen?: (path: string, onConnection: (socket: net.Socket) => void) => net.Server;
  /** Livehime needs ~200 ms after a client drop before it listens again. */
  reconnectDelayMs?: number;
  permissionRetryMs?: number;
  log?: (event: string, data?: Record<string, unknown>) => void;
  now?: () => number;
}

const defaultListen = (path: string, onConnection: (socket: net.Socket) => void): net.Server => {
  const server = net.createServer(onConnection);
  server.listen(path);
  return server;
};

interface Waiter<T> {
  startedAt: number;
  resolve: (result: T) => void;
  timer: ReturnType<typeof setTimeout>;
}

export type AddressResult = { ok: true; addr: StreamAddr } | { ok: false; error: "disabled" | "not_connected" | "timeout"; message: string };

export class LivehimeIpc {
  private readonly enabled: boolean;
  private readonly pipe: string;
  private readonly mutexName: string;
  private readonly log: (event: string, data?: Record<string, unknown>) => void;
  private readonly connectTransport: (path: string) => net.Socket;
  private readonly listenTransport: (path: string, onConnection: (socket: net.Socket) => void) => net.Server;
  private readonly reconnectDelayMs: number;
  private readonly permissionRetryMs: number;
  private readonly now: () => number;

  private mutex: MutexPort | null;
  private mutexHeld = false;
  private role: "server" | "client" | "idle" = "idle";
  private started = false;
  private stopped = false;
  private connected = false;
  private socket: net.Socket | null = null;
  private server: net.Server | null = null;
  private parser = new LivehimeParser();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastAddr: StreamAddr | null = null;
  private lastError: string | null = null;
  private lastPingMs: number | null = null;
  private loggedDown = false;
  private readonly loggedOnce = new Set<string>();
  private pongWaiters: Waiter<{ ok: boolean; latencyMs?: number; error?: string }>[] = [];
  private addrWaiters: Waiter<AddressResult>[] = [];
  private stopListeners: ((addr: StreamAddr) => void)[] = [];

  constructor(options: LivehimeOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.pipe = options.pipe ?? LIVEHIME_IPC_PIPE;
    this.mutexName = options.mutexName ?? LIVEHIME_IPC_MUTEX;
    this.mutex = options.mutex === undefined ? null : options.mutex;
    this.connectTransport = options.connect ?? ((path) => net.connect(path));
    this.listenTransport = options.listen ?? defaultListen;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 300;
    this.permissionRetryMs = options.permissionRetryMs ?? 5_000;
    this.log = options.log ?? (() => undefined);
    this.now = options.now ?? (() => Date.now());
  }

  status(): LivehimeStatus {
    return {
      enabled: this.enabled,
      role: this.role,
      connected: this.connected,
      lastAddr: this.lastAddr,
      lastError: this.lastError,
      lastPingMs: this.lastPingMs,
    };
  }

  onStopRequested(listener: (addr: StreamAddr) => void): () => void {
    this.stopListeners.push(listener);
    return () => {
      this.stopListeners = this.stopListeners.filter((entry) => entry !== listener);
    };
  }

  start(): void {
    if (!this.enabled || this.started || this.stopped) return;
    this.started = true;
    void this.determineRole();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.settleWaiters("link stopped");
    this.socket?.destroy();
    this.socket = null;
    this.server?.close();
    this.server = null;
    this.connected = false;
    if (this.mutexHeld) {
      this.mutex?.release();
      this.mutexHeld = false;
    }
  }

  /** Round-trip a `0x66`; Livehime answers `0x67` and the link answers `0x6b` to end the handshake. */
  async ping(timeoutMs = 3_000): Promise<{ ok: boolean; latencyMs?: number; error?: string; message?: string }> {
    if (!this.enabled) return { ok: false, error: "disabled", message: "Livehime IPC is off" };
    if (!this.connected) return { ok: false, error: "not_connected", message: this.lastError ?? "not connected to Livehime" };
    return await new Promise((resolve) => {
      const waiter: Waiter<{ ok: boolean; latencyMs?: number; error?: string }> = {
        startedAt: this.now(),
        resolve,
        timer: setTimeout(() => {
          this.pongWaiters = this.pongWaiters.filter((entry) => entry !== waiter);
          this.lastError = `ping timeout after ${timeoutMs} ms`;
          resolve({ ok: false, error: "timeout", message: this.lastError });
        }, timeoutMs),
      };
      this.pongWaiters.push(waiter);
      if (!this.send(LivehimeMsg.ObsToLivehimeAck)) {
        clearTimeout(waiter.timer);
        this.pongWaiters = this.pongWaiters.filter((entry) => entry !== waiter);
        resolve({ ok: false, error: "not_connected", message: this.lastError ?? "not connected to Livehime" });
      }
    });
  }

  /** Ask Livehime for the RTMP endpoint of the live session it is about to start. */
  async requestStreamAddr(timeoutMs = 8_000): Promise<AddressResult> {
    if (!this.enabled) return { ok: false, error: "disabled", message: "Livehime IPC is off" };
    if (!this.connected) return { ok: false, error: "not_connected", message: this.lastError ?? "not connected to Livehime" };
    return await new Promise((resolve) => {
      const waiter: Waiter<AddressResult> = {
        startedAt: this.now(),
        resolve,
        timer: setTimeout(() => {
          this.addrWaiters = this.addrWaiters.filter((entry) => entry !== waiter);
          this.lastError = `no 0x69 within ${timeoutMs} ms`;
          resolve({ ok: false, error: "timeout", message: this.lastError });
        }, timeoutMs),
      };
      this.addrWaiters.push(waiter);
      if (!this.send(LivehimeMsg.ObsRequestStartLive)) {
        clearTimeout(waiter.timer);
        this.addrWaiters = this.addrWaiters.filter((entry) => entry !== waiter);
        resolve({ ok: false, error: "not_connected", message: this.lastError ?? "not connected to Livehime" });
      }
    });
  }

  // ---- role and transport -----------------------------------------------------------------------------------------

  private async determineRole(): Promise<void> {
    if (!this.enabled || this.stopped) return;
    if (this.mutexHeld) {
      this.role = "server";
      this.openListener();
      return;
    }
    if (this.mutex === null) this.mutex = await defaultMutex();
    if (this.mutex === null) {
      this.role = "idle";
      this.lastError = "role mutex unavailable: kernel32!CreateMutexW is Windows only";
      this.logOnce("livehime_role_unavailable", { reason: this.lastError });
      return;
    }
    let verdict: MutexVerdict;
    try {
      verdict = await this.mutex.acquire(this.mutexName);
    } catch {
      verdict = "unavailable";
    }
    if (verdict === "unavailable") {
      this.role = "idle";
      this.lastError = "role mutex unavailable: CreateMutexW failed";
      this.logOnce("livehime_role_unavailable", { reason: this.lastError });
      return;
    }
    if (verdict === "acquired") {
      this.mutexHeld = true;
      this.role = "server";
      this.openListener();
      return;
    }
    // Livehime owns the mutex, so it is the pipe server and we can only dial in (and only elevated).
    // Release our handle first, or the mutex outlives Livehime and nobody can take the server role again.
    this.mutex.release();
    this.role = "client";
    this.openClient();
  }

  private openListener(): void {
    if (this.stopped) return;
    if (this.server !== null) {
      try {
        this.server.close();
      } catch {
        // already closed
      }
      this.server = null;
    }
    this.logOnce("livehime_listening", { pipe: this.pipe });
    let server: net.Server;
    try {
      server = this.listenTransport(this.pipe, (socket) => this.adopt(socket));
    } catch (error) {
      this.listenFailed(error as NodeJS.ErrnoException);
      return;
    }
    this.server = server;
    server.on("error", (error) => {
      this.listenFailed(error as NodeJS.ErrnoException);
      if (this.server === server) this.server = null;
      try {
        server.close();
      } catch {
        // already closed
      }
    });
  }

  private listenFailed(error: NodeJS.ErrnoException): void {
    if (error?.code === "EBUSY") {
      this.lastError = `listen busy: ${error.message}`;
      this.logOnce("livehime_listen_busy", { pipe: this.pipe, error: this.lastError });
      this.scheduleReconnect(this.permissionRetryMs);
      return;
    }
    this.lastError = `listen failed: ${error?.message ?? String(error)}`;
    this.log("livehime_listen_failed", { error: this.lastError });
    this.scheduleReconnect(this.reconnectDelayMs);
  }

  private openClient(): void {
    if (this.stopped) return;
    let socket: net.Socket;
    try {
      socket = this.connectTransport(this.pipe);
    } catch (error) {
      this.lastError = `connect failed: ${error instanceof Error ? error.message : String(error)}`;
      this.scheduleReconnect(this.reconnectDelayMs);
      return;
    }
    this.adopt(socket);
  }

  private adopt(socket: net.Socket): void {
    if (this.socket !== null && this.socket !== socket) {
      try {
        this.socket.destroy();
      } catch {
        // already gone
      }
    }
    this.socket = socket;
    this.parser = new LivehimeParser();
    this.connected = false;
    socket.on("data", (chunk: Buffer) => this.onData(socket, chunk));
    socket.on("error", (error: NodeJS.ErrnoException) => this.onSocketError(socket, error));
    socket.on("close", () => this.onSocketClose(socket));
    if (this.role === "server") this.onOpen(socket);
    else socket.on("connect", () => this.onOpen(socket));
  }

  private onOpen(socket: net.Socket): void {
    if (socket !== this.socket) return;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.connected = true;
    this.lastError = null;
    this.loggedDown = false;
    this.log("livehime_connected", { role: this.role, pipe: this.pipe });
  }

  private onData(socket: net.Socket, chunk: Buffer): void {
    if (socket !== this.socket) return;
    let frames: LivehimeFrame[];
    try {
      frames = this.parser.push(chunk);
    } catch (error) {
      this.lastError = `protocol error: ${error instanceof Error ? error.message : String(error)}`;
      try {
        socket.destroy();
      } catch {
        // already gone
      }
      return;
    }
    for (const frame of frames) this.handleFrame(frame);
  }

  private handleFrame(frame: LivehimeFrame): void {
    switch (frame.type) {
      case LivehimeMsg.LivehimeToObs:
        this.send(LivehimeMsg.ObsToLivehimeAck);
        return;
      case LivehimeMsg.Bothway: {
        // never answer 0x67 with 0x67: Livehime would answer its own pong forever; 0x6b ends the handshake
        this.send(LivehimeMsg.BothwayAck);
        if (this.pongWaiters.length > 0) {
          this.lastPingMs = Math.max(0, this.now() - this.pongWaiters[0]!.startedAt);
          for (const waiter of this.pongWaiters.splice(0)) {
            clearTimeout(waiter.timer);
            waiter.resolve({ ok: true, latencyMs: Math.max(0, this.now() - waiter.startedAt) });
          }
        }
        return;
      }
      case LivehimeMsg.LivehimeStartStreaming: {
        let addr: StreamAddr;
        try {
          addr = parseStreamAddr(frame.pickle);
        } catch (error) {
          this.lastError = `bad address payload: ${error instanceof Error ? error.message : String(error)}`;
          for (const waiter of this.addrWaiters.splice(0)) {
            clearTimeout(waiter.timer);
            waiter.resolve({ ok: false, error: "timeout", message: this.lastError });
          }
          return;
        }
        this.lastAddr = addr;
        for (const waiter of this.addrWaiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.resolve({ ok: true, addr });
        }
        return;
      }
      case LivehimeMsg.LivehimeStopStreaming: {
        let addr: StreamAddr;
        try {
          addr = parseStreamAddr(frame.pickle);
        } catch {
          return;
        }
        for (const listener of [...this.stopListeners]) listener(addr);
        return;
      }
      default:
        return;
    }
  }

  private send(type: number): boolean {
    const socket = this.socket;
    if (socket === null || !this.connected) return false;
    try {
      socket.write(encodeFrame(type));
      return true;
    } catch (error) {
      this.lastError = `write failed: ${error instanceof Error ? error.message : String(error)}`;
      return false;
    }
  }

  private onSocketError(socket: net.Socket, error: NodeJS.ErrnoException): void {
    if (socket !== this.socket) return;
    if (error.code === "EACCES") {
      // Livehime serves the pipe with the default DACL: read for everyone, write only for an elevated token
      this.lastError = `permission denied: ${error.message}`;
      this.logOnce("livehime_permission_denied", { pipe: this.pipe, role: this.role });
      return;
    }
    this.lastError = `socket error: ${error.code ?? error.message}`;
  }

  private onSocketClose(socket: net.Socket): void {
    if (socket !== this.socket) return;
    this.socket = null;
    this.connected = false;
    this.parser.reset();
    this.settleWaiters("connection lost");
    if (!this.loggedDown) {
      this.loggedDown = true;
      this.log("livehime_unavailable", { role: this.role, lastError: this.lastError });
    }
    const permission = this.lastError?.startsWith("permission denied") === true;
    this.scheduleReconnect(permission ? this.permissionRetryMs : this.reconnectDelayMs);
  }

  private settleWaiters(why: string): void {
    for (const waiter of this.pongWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, error: "not_connected", latencyMs: undefined });
    }
    for (const waiter of this.addrWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, error: "not_connected", message: why });
    }
  }

  private scheduleReconnect(delayMs: number): void {
    if (!this.enabled || this.stopped || this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.determineRole();
    }, delayMs);
  }

  private logOnce(event: string, data: Record<string, unknown>): void {
    if (this.loggedOnce.has(event)) return;
    this.loggedOnce.add(event);
    this.log(event, data);
  }
}

// ---- the stream link ----------------------------------------------------------------------------------------------

export interface OutputPort {
  readonly enabled: boolean;
  status(): { connected: boolean };
  getStreamStatus(): Promise<{ ok: boolean; code?: number; comment?: string; active?: boolean; reconnecting?: boolean; timecode?: string | null }>;
  setCustomRtmpStream(server: string, key: string): Promise<{ ok: boolean; code?: number; comment?: string }>;
  startStream(): Promise<{ ok: boolean; code?: number; comment?: string }>;
  stopStream(): Promise<{ ok: boolean; code?: number; comment?: string }>;
}

export interface LivehimeStreamStatus {
  enabled: boolean;
  role: "server" | "client" | "idle";
  connected: boolean;
  streaming: boolean;
  lastError: string | null;
  lastAddr: boolean;
  lastAction: string | null;
}

export type StreamStartError = "disabled" | "obs_disabled" | "obs_not_connected" | "livehime_not_connected" | "timeout" | "already_streaming" | "obs_refused";

export interface LivehimeLinkOptions {
  ipc: LivehimeIpc;
  output: OutputPort;
  log?: (event: string, data?: Record<string, unknown>) => void;
  now?: () => number;
  /** How often a dropped push is retried while the stream is wanted. */
  recoverMs?: number;
  /** An active output whose OBS clock has not moved for this long is restarted. */
  stallMs?: number;
  /** Called when Livehime sends a stop-streaming command (e.g. platform cut or manual stop). */
  onHostStop?: (addr: StreamAddr) => void;
}

/**
 * Keeps the RTMP push alive: start on request, stop when Livehime asks, and re-establish a push that died
 * (an OBS reconnect that gave up, a network drop) while the stream is still wanted.
 */
export class LivehimeLink {
  private readonly ipc: LivehimeIpc;
  private readonly output: OutputPort;
  private readonly log: (event: string, data?: Record<string, unknown>) => void;
  private readonly now: () => number;
  private readonly recoverMs: number;
  private granted: StreamAddr | null = null;
  private wanted = false;
  /** What OBS itself last reported (`outputActive`), so a push started outside this process is still visible. */
  private outputActive: boolean | null = null;
  /** OBS's own stream clock: if it stops moving while the output says active, the push is a zombie. */
  private lastTimecode: string | null = null;
  private lastTimecodeAt = 0;
  /** An active output whose clock has not moved for this long is restarted. */
  private readonly stallMs: number;
  private lastActionAt = 0;
  private lastAction: string | null = null;
  private busy = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: LivehimeLinkOptions) {
    this.ipc = options.ipc;
    this.output = options.output;
    this.log = options.log ?? (() => undefined);
    this.now = options.now ?? (() => Date.now());
    this.recoverMs = options.recoverMs ?? 15_000;
    this.stallMs = options.stallMs ?? 30_000;
    this.ipc.onStopRequested((addr) => {
      if (this.granted === null || this.granted.server !== addr.server || this.granted.key !== addr.key) {
        this.log("livehime_stop_ignored", { server: addr.server });
        return;
      }
      this.wanted = false;
      void this.output.stopStream().then((reply) => {
        if (reply.ok) {
          this.granted = null;
          this.outputActive = false;
          this.lastAction = "host_stopped";
          this.log("livehime_stop_applied", { server: addr.server });
          options.onHostStop?.(addr);
        } else {
          this.log("livehime_stop_failed", { code: reply.code, comment: reply.comment });
        }
      });
    });
  }

  status(): LivehimeStreamStatus {
    const ipc = this.ipc.status();
    return {
      enabled: ipc.enabled,
      role: ipc.role,
      connected: ipc.connected,
      streaming: this.granted !== null || this.outputActive === true,
      lastError: ipc.lastError,
      lastAddr: ipc.lastAddr !== null,
      lastAction: this.lastAction,
    };
  }

  /** The stream is wanted from now on (the character is in a world): start it and keep it up. */
  requireStreaming(on: boolean): void {
    this.wanted = on;
    if (!on && this.granted !== null) void this.stopStreaming();
  }

  /** What OBS reported about the output (called by the daemon's one-second health poll). */
  noteOutput(active: boolean, timecode?: string | null): void {
    this.outputActive = active;
    const clock = timecode ?? null;
    if (clock === null) return;
    if (clock !== this.lastTimecode) {
      this.lastTimecode = clock;
      this.lastTimecodeAt = this.now();
    }
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.healthCheck();
    }, 5_000);
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** One attempt to put a live RTMP push up through Livehime. */
  async ensureStreaming(timeoutMs = 8_000): Promise<{ ok: boolean; error?: StreamStartError; message?: string }> {
    if (this.busy) return { ok: false, error: "timeout", message: "a start is already in flight" };
    this.busy = true;
    try {
      if (!this.ipc.status().enabled) return { ok: false, error: "disabled", message: "Livehime IPC is off" };
      if (!this.output.enabled) return { ok: false, error: "obs_disabled", message: "OBS WebSocket is not configured" };
      if (!this.output.status().connected) return { ok: false, error: "obs_not_connected", message: "OBS is not connected" };
      const ipc = this.ipc.status();
      if (!ipc.connected) return { ok: false, error: "livehime_not_connected", message: ipc.lastError ?? "not connected to Livehime" };

      const stream = await this.output.getStreamStatus();
      if (!stream.ok) return { ok: false, error: "obs_refused", message: stream.comment ?? `OBS code ${stream.code ?? 0}` };
      if (stream.active === true) {
        this.wanted = true;
        this.granted = this.granted ?? ipc.lastAddr;
        return { ok: true };
      }

      const addr = await this.ipc.requestStreamAddr(timeoutMs);
      if (!addr.ok) return { ok: false, error: addr.error === "timeout" ? "timeout" : "livehime_not_connected", message: addr.message };
      const settings = await this.output.setCustomRtmpStream(addr.addr.server, addr.addr.key);
      if (!settings.ok) return { ok: false, error: "obs_refused", message: settings.comment ?? `OBS code ${settings.code ?? 0}` };
      const started = await this.output.startStream();
      if (!started.ok) return { ok: false, error: "obs_refused", message: started.comment ?? `OBS code ${started.code ?? 0}` };
      this.granted = addr.addr;
      this.wanted = true;
      this.lastAction = "started";
      this.lastActionAt = this.now();
      this.log("stream_started", { server: addr.addr.server });
      return { ok: true };
    } finally {
      this.busy = false;
    }
  }

  async stopStreaming(): Promise<{ ok: boolean; message?: string }> {
    this.wanted = false;
    if (!this.output.enabled) return { ok: false, message: "OBS WebSocket is not configured" };
    const stream = await this.output.getStreamStatus();
    if (!stream.ok) return { ok: false, message: stream.comment ?? `OBS code ${stream.code ?? 0}` };
    if (stream.active !== true) {
      this.granted = null;
      return { ok: true };
    }
    const reply = await this.output.stopStream();
    if (reply.ok) {
      this.granted = null;
      this.outputActive = false;
      this.lastAction = "stopped";
      this.lastActionAt = this.now();
    }
    return { ok: reply.ok, message: reply.comment };
  }

  /**
   * Called on a timer: a push that died while still wanted is put back up, at most once per recover window.
   * A push that reports active but whose clock has not moved is a zombie (the relay is gone): stop it first,
   * otherwise `StartStream` would be refused as already active.
   */
  async healthCheck(): Promise<void> {
    if (!this.wanted || this.busy) return;
    if (this.now() - this.lastActionAt < this.recoverMs) return;
    const status = this.ipc.status();
    if (!status.connected || !this.output.status().connected) return;
    const stream = await this.output.getStreamStatus();
    if (!stream.ok) return;
    if (stream.active === true) {
      const stalled = this.lastTimecodeAt > 0 && this.now() - this.lastTimecodeAt > this.stallMs;
      if (!stalled) return;
      this.log("stream_stalled", { timecode: stream.timecode ?? null });
      const stopped = await this.output.stopStream();
      if (!stopped.ok) {
        this.log("stream_stop_refused", { code: stopped.code, comment: stopped.comment });
        return;
      }
      this.outputActive = false;
      this.granted = null;
      this.lastTimecode = null;
      this.lastTimecodeAt = this.now();
      this.lastActionAt = 0;
    }
    this.lastActionAt = this.now();
    this.lastAction = "recovering";
    this.log("stream_recovering", {});
    const result = await this.ensureStreaming();
    if (!result.ok) this.log("stream_recover_failed", { error: result.error, message: result.message });
  }
}
