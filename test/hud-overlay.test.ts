import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { HudServer, type HudSource } from "../src/hud/server";
import type { RuntimeEvent, RuntimeSnapshot } from "../src/core/runtime-loop";

const PUBLIC_DIR = resolve(import.meta.dir, "../public");
const REPO = "github.com/maxesisnclaw/myelin-pz-mind";
const MESSAGE = "新增「进屋自动扫医疗品」技能，路过诊所优先拿缝合针和绷带";

interface OverlayModule {
  COMMIT_SHOWN_MS: number;
  commitCard: (snapshot: unknown, now?: number) => { message: string; repo: string } | null;
  danmakuCard: (snapshot: unknown, now?: number) => unknown;
  toastRows: (snapshot: unknown, now?: number) => Array<{ text: string; kind: string; opacity: number }>;
  vitalRows: (snapshot: unknown) => Array<{ key: string; value: string }>;
  activityText: (snapshot: unknown) => string;
  statusWord: (snapshot: unknown) => string;
  previewSnapshot: (message: string, repo: string, now?: number) => Record<string, unknown>;
  render: (doc: unknown, snapshot: unknown, now?: number) => void;
}

let overlay: OverlayModule;
let standby: {
  standbyView: (snapshot: unknown, now?: number) => {
    gen: string;
    title: string;
    countdown: number | null;
    death: string;
    commit: string;
    repo: string;
  };
};
const NOW = 1_700_000_000_000;

function snapshot(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    t: NOW,
    tick: 12,
    seq: 40,
    running: true,
    thinking: false,
    world: "Myelin",
    summaryText: "Tester 生命 86% 室内 厨房 最近威胁 6.4 格",
    vitals: { 生命: "86%", 负重: "8.4/11" },
    character: { name: "Lena", generation: 3, day: 12, clock: "19:17", location: "厨房" },
    generation: { generation: 3, dead: false, countdownEndsAt: null, remainingSec: null, lastDeath: null },
    cost: { symbol: "¥", local: 1.23, inputM: 0.31, outputM: 0.05, cacheReadM: 1.26 },
    focus: null,
    macroGoal: { title: "把厨房的医疗品搬回安全屋", note: "还差一趟", at: NOW },
    activeSkill: null,
    lastAction: null,
    tokens: { input: 1200, output: 340, cacheRead: 5600, cacheWrite: 0, calls: 3 },
    modules: [],
    toasts: [],
    commits: [],
    danmaku: null,
    ...extra,
  };
}

function freshCommit(at = NOW - 1000): Record<string, unknown> {
  return { message: MESSAGE, repoDisplay: REPO, at };
}

interface FakeNode {
  id?: string;
  className: string;
  textContent: string;
  hidden: boolean;
  style: Record<string, string>;
  dataset: Record<string, string>;
  children: FakeNode[];
  append(...nodes: FakeNode[]): void;
}

function fakeDoc(ids: string[]): { doc: Record<string, unknown>; nodes: Map<string, FakeNode> } {
  const nodes = new Map<string, FakeNode>();
  const make = (id?: string): FakeNode => {
    const node: FakeNode = {
      id,
      className: "",
      textContent: "",
      hidden: false,
      style: {},
      dataset: {},
      children: [],
      append(...children: FakeNode[]) {
        node.children.push(...children);
        node.textContent += children.map((child) => child.textContent).join("");
      },
    };
    return node;
  };
  for (const id of ids) nodes.set(id, make(id));
  return {
    doc: {
      getElementById: (id: string) => nodes.get(id) ?? null,
      createElement: () => make(),
    },
    nodes,
  };
}

const OVERLAY_IDS = [
  "ov-name", "ov-gen", "ov-status", "ov-clock", "ov-loc", "ov-macro", "ov-macro-title", "ov-macro-note",
  "ov-vitals", "ov-goal", "ov-summary", "ov-cost-local", "ov-tok-in", "ov-tok-out", "ov-tok-cr",
  "ov-toasts", "dm-card", "dm-user", "dm-text", "dm-reply", "cm-card", "cm-msg", "cm-repo",
];

class FakeSource implements HudSource {
  constructor(public state: RuntimeSnapshot) {}
  private readonly listeners = new Set<(event: RuntimeEvent) => void>();
  readonly directives: string[] = [];
  getState(): RuntimeSnapshot {
    return this.state;
  }
  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  async directive(text: string): Promise<unknown> {
    this.directives.push(text);
    return { ok: true };
  }
  emit(event: RuntimeEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

beforeAll(async () => {
  overlay = (await import(pathToFileURL(join(PUBLIC_DIR, "overlay.js")).href)) as OverlayModule;
  standby = (await import(pathToFileURL(join(PUBLIC_DIR, "standby.js")).href)) as typeof standby;
});

describe("standby page", () => {
  test("counts down, names the cause of the last life, and shows the newest thing the AI wrote", () => {
    const dead = {
      generation: {
        generation: 2,
        dead: true,
        countdownEndsAt: NOW + 12_000,
        remainingSec: 12,
        lastDeath: { generation: 1, cause: "失血过多", at: NOW - 60_000, aliveMs: 600_000, gameDays: 2, zombieKills: 5 },
      },
      commits: [{ message: MESSAGE, repoDisplay: REPO, at: NOW - 5_000 }],
    };
    const view = standby.standbyView(dead, NOW);
    expect(view.gen).toBe("第 2 代 · Myelin");
    expect(view.title).toBe("第 2 代结束");
    expect(view.countdown).toBe(12);
    expect(view.death).toContain("失血过多");
    expect(view.death).toContain("第 2 天");
    expect(view.commit).toContain(MESSAGE);
    expect(view.repo).toBe(REPO);
    expect(standby.standbyView(dead, NOW + 13_000).countdown).toBe(0);
  });

  test("a live generation shows no countdown at all", () => {
    const alive = { generation: { generation: 3, dead: false, countdownEndsAt: null, remainingSec: null, lastDeath: null }, commits: [] };
    const view = standby.standbyView(alive, NOW);
    expect(view.countdown).toBeNull();
    expect(view.title).toContain("Myelin");
    expect(view.repo).toBe(REPO);
  });
});

describe("overlay page: the commit card", () => {
  test("shows the newest commit, with the sentence and the public repository, for 20 seconds", () => {
    const shown = snapshot({ commits: [freshCommit(NOW)] });
    expect(overlay.COMMIT_SHOWN_MS).toBe(20000);
    expect(overlay.commitCard(shown, NOW)).toEqual({ message: MESSAGE, repo: REPO });
    expect(overlay.commitCard(shown, NOW + 19_999)).not.toBeNull();
    expect(overlay.commitCard(shown, NOW + 20_001)).toBeNull();
  });

  test("yields the slot to a viewer reply and comes back once the reply is gone", () => {
    const reply = { user: "阿岚", question: "你现在在干嘛", reply: "在厨房翻医疗柜。", at: NOW - 1000 };
    const withReply = snapshot({ commits: [freshCommit(NOW - 1000)], danmaku: reply });
    expect(overlay.commitCard(withReply, NOW)).toBeNull();

    const oldReply = snapshot({ commits: [freshCommit(NOW - 1000)], danmaku: { ...reply, at: NOW - 31_000 } });
    expect(overlay.commitCard(oldReply, NOW)).toEqual({ message: MESSAGE, repo: REPO });
  });

  test("an empty repository config falls back to the public address instead of showing nothing", () => {
    const shown = snapshot({ commits: [{ message: MESSAGE, repoDisplay: "", at: NOW }] });
    expect(overlay.commitCard(shown, NOW)?.repo).toBe(REPO);
  });

  test("renders into the card without a hash and without internal words", () => {
    const { doc, nodes } = fakeDoc(OVERLAY_IDS);
    overlay.render(doc, snapshot({ commits: [freshCommit(NOW - 2000)] }), NOW);

    expect(nodes.get("cm-card")?.hidden).toBe(false);
    expect(nodes.get("cm-msg")?.textContent).toBe(MESSAGE);
    expect(nodes.get("cm-repo")?.textContent).toBe(REPO);
    expect(nodes.get("dm-card")?.hidden).toBe(true);

    const visible = [...nodes.values()].map((node) => node.textContent).join(" ");
    expect(visible).not.toMatch(/\b[0-9a-f]{7,40}\b/i);
    for (const word of ["感知层", "reflex", "perception", "manifest", "syscall", "coroutine"]) {
      expect(visible).not.toContain(word);
    }
  });

  test("hides the card again after 20 seconds and never shows it when a reply is up", () => {
    const { doc, nodes } = fakeDoc(OVERLAY_IDS);
    overlay.render(doc, snapshot({ commits: [freshCommit(NOW - 1000)] }), NOW + 21_000);
    expect(nodes.get("cm-card")?.hidden).toBe(true);

    overlay.render(
      doc,
      snapshot({ commits: [freshCommit(NOW - 1000)], danmaku: { user: "观众", question: "", reply: "马上就去。", at: NOW } }),
      NOW,
    );
    expect(nodes.get("cm-card")?.hidden).toBe(true);
    expect(nodes.get("dm-card")?.hidden).toBe(false);
  });

  test("the preview snapshot draws the same card for a screenshot", () => {
    const preview = overlay.previewSnapshot(MESSAGE, REPO, NOW);
    expect(overlay.commitCard(preview, NOW + 100)).toEqual({ message: MESSAGE, repo: REPO });
    const { doc, nodes } = fakeDoc(OVERLAY_IDS);
    overlay.render(doc, preview, NOW + 100);
    expect(nodes.get("cm-card")?.hidden).toBe(false);
    expect(nodes.get("cm-repo")?.textContent).toBe(REPO);
  });
});

describe("overlay page: the rest of the frame", () => {
  test("the macro line, the vitals and the activity line come straight from the snapshot", () => {
    const { doc, nodes } = fakeDoc(OVERLAY_IDS);
    overlay.render(doc, snapshot({ activeSkill: { name: "smart_medical", steps: 3, since: NOW } }), NOW);
    expect(nodes.get("ov-macro")?.hidden).toBe(false);
    expect(nodes.get("ov-macro-title")?.textContent).toBe("把厨房的医疗品搬回安全屋");
    expect(nodes.get("ov-vitals")?.textContent).toBe("生命86%负重8.4/11");
    expect(nodes.get("ov-goal")?.textContent).toBe("正在执行 smart_medical · 第 3 步");
    expect(nodes.get("ov-status")?.textContent).toBe("执行中");
  });

  test("the character card says whose life it is, which day and where", () => {
    const { doc, nodes } = fakeDoc(OVERLAY_IDS);
    overlay.render(doc, snapshot(), NOW);
    expect(nodes.get("ov-name")?.textContent).toBe("Lena");
    expect(nodes.get("ov-gen")?.textContent).toBe("第 3 代 · Myelin");
    expect(nodes.get("ov-clock")?.textContent).toBe("第 12 天 19:17");
    expect(nodes.get("ov-loc")?.textContent).toBe("厨房");
  });

  test("the panel says the adapter's vitals in Chinese, and keeps unknown keys as they are", () => {
    const { doc, nodes } = fakeDoc(OVERLAY_IDS);
    overlay.render(doc, snapshot({ vitals: { health: 100, endurance: 0.7, hunger: 0.2, custom: "x" } }), NOW);
    expect(nodes.get("ov-vitals")?.textContent).toBe("生命100体力70%饥饿20%customx");
  });

  test("the AI panel's top bar is the real 24 h spend and the three token kinds", () => {
    const { doc, nodes } = fakeDoc(OVERLAY_IDS);
    overlay.render(doc, snapshot(), NOW);
    expect(nodes.get("ov-cost-local")?.textContent).toBe("¥1.23");
    expect(nodes.get("ov-tok-in")?.textContent).toBe("0.31M");
    expect(nodes.get("ov-tok-out")?.textContent).toBe("0.05M");
    expect(nodes.get("ov-tok-cr")?.textContent).toBe("1.26M");
  });

  test("the activity word says what it is doing, in plain Chinese", () => {
    expect(overlay.activityText(snapshot())).toBe("待命");
    expect(overlay.activityText(snapshot({ thinking: true }))).toBe("正在想下一步");
    expect(overlay.statusWord(snapshot({ thinking: true }))).toBe("在想事情");
  });

  test("action lines are newest first, at most five, and fade on their own clock", () => {
    const toasts = Array.from({ length: 7 }, (_value, index) => ({
      id: `t-${index}`,
      text: `第 ${index} 行`,
      kind: index === 1 ? "gain" : index === 2 ? "warn" : "act",
      at: NOW - index * 100,
    }));
    const rows = overlay.toastRows(snapshot({ toasts }), NOW);
    expect(rows).toHaveLength(5);
    expect(rows[0]?.text).toBe("第 0 行");
    expect(rows[0]?.opacity).toBe(1);
    expect(rows[1]?.kind).toBe("gain");
    expect(rows[4]?.opacity).toBe(0.42);

    const faded = overlay.toastRows(snapshot({ toasts: [toasts[0]] }), NOW + 4500);
    expect(faded[0]?.opacity).toBeLessThan(0.5);
    expect(overlay.toastRows(snapshot({ toasts: [toasts[0]] }), NOW + 5001)).toEqual([]);
  });
});

describe("HUD pages and their static text", () => {
  test("the commit card markup has no hash field and no internal vocabulary", () => {
    const html = readFileSync(join(PUBLIC_DIR, "overlay.html"), "utf8");
    const css = readFileSync(join(PUBLIC_DIR, "overlay.css"), "utf8");
    const js = readFileSync(join(PUBLIC_DIR, "overlay.js"), "utf8");

    expect(html).toContain("AI 刚提交了新代码");
    expect(html).toContain(">刚刚<");
    expect(html).toContain('id="cm-card"');
    expect(html).not.toContain("cm-sha");
    expect(css).toContain("width: 50.6667rem");
    expect(css).toContain("font-size: 1.48rem");
    expect(css).toContain("color: #c9d8d1");
    expect(css).toContain("font-size: 1.05rem");

    for (const source of [html, js]) {
      for (const word of ["感知层", "reflex", "perception", "manifest", "syscall", "coroutine", "proposal"]) {
        expect(source).not.toContain(word);
      }
    }
  });

  test("the overlay's own text carries no git hash", () => {
    const html = readFileSync(join(PUBLIC_DIR, "overlay.html"), "utf8");
    const text = html.replace(/<[^>]+>/g, " ");
    expect(text).not.toMatch(/\b[0-9a-f]{7,40}\b/i);
  });
});

describe("HUD server", () => {
  const source = new FakeSource(snapshot({ commits: [freshCommit(NOW - 1000)] }) as unknown as RuntimeSnapshot);
  let server: HudServer;
  let base = "";

  beforeAll(() => {
    server = new HudServer({ runtime: source, port: 0, token: "s3cret", repoDisplay: REPO });
    server.start();
    base = server.url;
  });

  afterAll(() => {
    server.stop();
  });

  test("serves the overlay, the standby page and their assets", async () => {
    const overlayPage = await fetch(`${base}/overlay?token=s3cret`);
    expect(overlayPage.status).toBe(200);
    expect(overlayPage.headers.get("content-type")).toContain("text/html");
    expect(await overlayPage.text()).toContain('id="panel-ai"');

    const css = await fetch(`${base}/overlay.css?token=s3cret`);
    expect(css.status).toBe(200);
    expect(await css.text()).toContain(".cm-card");

    const standby = await fetch(`${base}/standby?token=s3cret`);
    expect(standby.status).toBe(200);
    expect(await standby.text()).toContain("Myelin 正在重新组装自己");
  });

  test("the token gates every route, in the header or in the query", async () => {
    expect((await fetch(`${base}/status`)).status).toBe(401);
    expect((await fetch(`${base}/status`, { headers: { authorization: "Bearer s3cret" } })).status).toBe(200);
    expect((await fetch(`${base}/status?token=s3cret`)).status).toBe(200);
  });

  test("status is a read-only view of the same snapshot, commits and module health included", async () => {
    const response = await fetch(`${base}/status?token=s3cret`);
    const status = (await response.json()) as Record<string, unknown>;
    expect(status.ok).toBe(true);
    expect(status.repoDisplay).toBe(REPO);
    expect(status.recentCommits).toEqual([freshCommit(NOW - 1000)]);
    expect(status.modules).toEqual([]);
    expect(status.tokens).toEqual({ input: 1200, output: 340, cacheRead: 5600, cacheWrite: 0, calls: 3 });
    expect(status.activeSkill).toBeNull();
  });

  test("a directive reaches the runtime and a GET is refused", async () => {
    const posted = await fetch(`${base}/directive?token=s3cret`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "去楼上看一眼" }),
    });
    expect(posted.status).toBe(202);
    expect(source.directives).toEqual(["去楼上看一眼"]);
    expect((await fetch(`${base}/directive?token=s3cret`)).status).toBe(405);
  });

  test("the event feed opens with the snapshot and then forwards each event", async () => {
    const response = await fetch(`${base}/events?token=s3cret`);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    const first = decoder.decode((await reader.read()).value);
    expect(first).toContain("event: snapshot");
    expect(first).toContain(REPO);

    source.emit({ type: "commitEvent", commit: { message: MESSAGE, repoDisplay: REPO, at: NOW } });
    const second = decoder.decode((await reader.read()).value);
    expect(second).toContain("event: commitEvent");
    expect(second).toContain(MESSAGE);

    // a snapshot event carries the snapshot itself (the overlay draws `e.data` as one), never the envelope
    source.emit({ type: "snapshot", snapshot: { ...(source.state as unknown as Record<string, unknown>), tick: 99 } as unknown as RuntimeSnapshot });
    const third = decoder.decode((await reader.read()).value);
    const payload = JSON.parse(/data: (.+)/.exec(third)![1]!);
    expect(payload.tick).toBe(99);
    expect(payload.type).toBeUndefined();

    await reader.cancel();
  });

  test("standby.css hides .st-count when hidden attribute is set (no bare '秒后回到新的世界')", () => {
    const css = readFileSync(join(PUBLIC_DIR, "standby.css"), "utf8");
    expect(css).toMatch(/\.st-count\[hidden\]\s*\{\s*display:\s*none;/);
  });

  test("overlay.css anchors newest toast at the bottom and stacks older toasts upward", () => {
    const css = readFileSync(join(PUBLIC_DIR, "overlay.css"), "utf8");
    expect(css).toMatch(/\.toasts\s*\{[^}]*flex-direction:\s*column-reverse;/);
  });
});
