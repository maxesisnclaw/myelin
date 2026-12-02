/**
 * The stream shell: a few static pages over one live event feed.
 *
 * It owns nothing and decides nothing — it forwards the runtime's snapshot and events to whatever OBS
 * (or a browser) has open, and takes one human directive back. It binds to loopback on 18999 by default,
 * deliberately away from every port any other process on this machine already uses.
 */
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import type { RuntimeEvent, RuntimeSnapshot } from "../core/runtime-loop";

/** The slice of the runtime the shell needs. A test can stand in for it without a world. */
export interface HudSource {
  getState(): RuntimeSnapshot;
  subscribe(listener: (event: RuntimeEvent) => void): () => void;
  directive(text: string): Promise<unknown>;
}

export interface HudServerOptions {
  runtime: HudSource;
  /** 0 picks a free port (tests). */
  port?: number;
  hostname?: string;
  /** When set, every request needs `Authorization: Bearer <token>` or `?token=<token>`. */
  token?: string;
  /** The public repository shown on the commit card. */
  repoDisplay: string;
  publicDir?: string;
  heartbeatMs?: number;
  /** Live facts outside the runtime (game, OBS, push, danmaku, repository), merged into `/status`. */
  statusExtra?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface HudStatus {
  ok: boolean;
  repoDisplay: string;
  state: RuntimeSnapshot;
  recentCommits: RuntimeSnapshot["commits"];
  modules: RuntimeSnapshot["modules"];
  tokens: RuntimeSnapshot["tokens"];
  activeSkill: RuntimeSnapshot["activeSkill"];
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

const STATIC_FILES = new Set(["overlay.html", "overlay.css", "overlay.js", "standby.html", "standby.css", "standby.js", "live.css"]);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export class HudServer {
  private readonly options: HudServerOptions;
  private readonly publicDir: string;
  private server: ReturnType<typeof Bun.serve> | null = null;

  constructor(options: HudServerOptions) {
    this.options = options;
    this.publicDir = resolve(options.publicDir ?? join(import.meta.dir, "../../public"));
  }

  get port(): number {
    return this.server?.port ?? 0;
  }

  get url(): string {
    return `http://${this.options.hostname ?? "127.0.0.1"}:${this.port}`;
  }

  start(): this {
    if (this.server !== null) return this;
    this.server = Bun.serve({
      port: this.options.port ?? 18999,
      hostname: this.options.hostname ?? "127.0.0.1",
      idleTimeout: 30,
      fetch: (request) => this.handle(request),
    });
    return this;
  }

  stop(): void {
    if (this.server === null) return;
    this.server.stop(true);
    this.server = null;
  }

  private handle(request: Request): Response | Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (!this.authorized(request, url)) return json({ error: "unauthorized" }, 401);

    switch (path) {
      case "/":
      case "/overlay":
        return this.file("overlay.html");
      case "/standby":
        return this.file("standby.html");
      case "/events":
        return this.events();
      case "/status":
        return this.statusResponse();
      case "/directive":
        return this.directive(request);
      default:
        break;
    }
    const name = path.replace(/^\/+/, "");
    if (STATIC_FILES.has(name)) return this.file(name);
    return json({ error: "not_found", path }, 404);
  }

  status(): HudStatus {
    const state = this.options.runtime.getState();
    return {
      ok: true,
      repoDisplay: this.options.repoDisplay,
      state,
      recentCommits: state.commits,
      modules: state.modules,
      tokens: state.tokens,
      activeSkill: state.activeSkill,
    };
  }

  /** `/status`: the snapshot above, plus whatever the daemon can see directly (game, OBS, push, danmaku, repo). */
  private async statusResponse(): Promise<Response> {
    const base = this.status() as unknown as Record<string, unknown>;
    if (this.options.statusExtra !== undefined) {
      try {
        const extra = await this.options.statusExtra();
        for (const [key, value] of Object.entries(extra)) {
          if (!(key in base)) base[key] = value;
        }
      } catch (error) {
        base.statusError = error instanceof Error ? error.message : String(error);
      }
    }
    return json(base);
  }

  private async directive(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    let body: unknown;
    try {
      body = await request.json();
    } catch (error) {
      return json({ ok: false, error: "body must be JSON" }, 400);
    }
    const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    const text = typeof record.text === "string" ? record.text.trim() : "";
    if (text.length === 0) return json({ ok: false, error: "text must be a non-empty string" }, 400);
    void this.options.runtime.directive(text).catch(() => undefined);
    return json({ ok: true, accepted: text }, 202);
  }

  private events(): Response {
    const runtime = this.options.runtime;
    const encoder = new TextEncoder();
    let close: (() => void) | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let closed = false;
        const send = (event: string, data: unknown): void => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch (error) {
            closed = true;
          }
        };
        const unsubscribe = runtime.subscribe((event: RuntimeEvent) =>
          // a snapshot event carries the snapshot itself, like the first one; everything else carries its event
          send(event.type, event.type === "snapshot" ? event.snapshot : event),
        );
        const heartbeat = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(": ping\n\n"));
          } catch (error) {
            closed = true;
          }
        }, this.options.heartbeatMs ?? 10000);
        send("snapshot", runtime.getState());
        close = () => {
          closed = true;
          clearInterval(heartbeat);
          unsubscribe();
        };
      },
      cancel: () => {
        close?.();
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    });
  }

  private file(name: string): Response {
    const safe = normalize(name).replace(/^([/\\])+/, "");
    if (!STATIC_FILES.has(safe)) return json({ error: "not_found" }, 404);
    const absolute = join(this.publicDir, safe);
    if (!existsSync(absolute)) return json({ error: "not_found", file: safe }, 404);
    const body = readFileSync(absolute);
    return new Response(body, {
      headers: {
        "content-type": CONTENT_TYPES[extname(safe)] ?? "application/octet-stream",
        "cache-control": "no-store",
      },
    });
  }

  private authorized(request: Request, url: URL): boolean {
    const token = this.options.token;
    if (token === undefined || token.length === 0) return true;
    if (request.headers.get("authorization") === `Bearer ${token}`) return true;
    return url.searchParams.get("token") === token;
  }
}
