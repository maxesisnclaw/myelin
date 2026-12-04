import { describe, expect, test } from "bun:test";
import { PzAdapter, type FetchLike } from "../src/adapters/pz/pz-adapter";

interface RecordedCall {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}

function bridge(routes: Record<string, unknown>, calls: RecordedCall[]): FetchLike {
  return async (url, init) => {
    const path = new URL(url).pathname;
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ url, method: init?.method ?? "GET", body });
    if (!(path in routes)) return new Response(JSON.stringify({ ok: false, error: "no_such_endpoint" }), { status: 404 });
    return new Response(JSON.stringify(routes[path]), { status: 200, headers: { "content-type": "application/json" } });
  };
}

const observationRoutes = {
  "/state": { ok: true, name: "Tester", bodyHealth: 90 },
  "/inventory": { ok: true, items: [] },
  "/ctl/state": { ok: true, frame: 42, armed: true },
  "/sectors": { ok: true, sectors: [] },
  "/nearby/doors": { ok: true, doors: [] },
  "/containers": { ok: true, containers: [] },
  "/fences": { ok: true, fences: [] },
  "/ui/windows": { ok: true, paused: false, gameSpeed: 1, windows: [] },
      "/nearby/beds": { ok: true, beds: [] },
      "/nearby/fixtures": { ok: true, fixtures: [] },
};

describe("PzAdapter", () => {
  test("raw() collects every observation endpoint into one snapshot", async () => {
    const calls: RecordedCall[] = [];
    const adapter = new PzAdapter({ fetchImpl: bridge(observationRoutes, calls) });

    const snapshot = await adapter.raw();

    expect(calls).toHaveLength(10);
    expect(snapshot.seq).toBe(42);
    expect((snapshot.data.state as { name: string }).name).toBe("Tester");
    expect(snapshot.data.doors).toEqual({ ok: true, doors: [] });
    expect(snapshot.data.ui).toEqual({ ok: true, paused: false, gameSpeed: 1, windows: [] });
    expect(Object.keys(snapshot.data).sort()).toEqual(
      ["beds", "containers", "control", "doors", "fences", "fixtures", "inventory", "landmarks", "sectors", "state", "tick", "ui"].sort(),
    );
    expect(snapshot.data.landmarks).toEqual([]);
  });

  test("nav_goto becomes a navigate intent with the bridge's own lease", async () => {
    const prev = process.env.MYELIN_HUMAN_GUARD;
    delete process.env.MYELIN_HUMAN_GUARD;
    try {
      const calls: RecordedCall[] = [];
      const adapter = new PzAdapter({ fetchImpl: bridge({ "/ctl/intent": { ok: true, accepted: true } }, calls) });

      const result = await adapter.invoke("nav_goto", { x: 10, y: 20, run: true, wait: false }, new AbortController().signal);

      expect(result.ok).toBe(true);
      expect(calls[0]?.url.endsWith("/ctl/intent")).toBe(true);
      expect(calls[0]?.body).toEqual({
        kind: "navigate",
        stance: "goto",
        anchor: { x: 10, y: 20 },
        params: { run: true },
        ttlMs: 12000,
      });
    } finally {
      if (prev === undefined) delete process.env.MYELIN_HUMAN_GUARD;
      else process.env.MYELIN_HUMAN_GUARD = prev;
    }
  });

  test("door_toggle and release_body are thin passthroughs", async () => {
    const calls: RecordedCall[] = [];
    const adapter = new PzAdapter({
      fetchImpl: bridge({ "/action/door_toggle": { ok: true }, "/ctl/release": { ok: true } }, calls),
    });

    await adapter.invoke("door_toggle", { objectKey: "door:1,2,0:3", op: "close" }, new AbortController().signal);
    await adapter.invoke("release_body", { reason: "test" }, new AbortController().signal);

    expect(calls[0]?.method).toBe("POST");
    expect(calls[1]?.url.endsWith("/ctl/release")).toBe(true);
    expect(calls[1]?.body).toEqual({ reason: "test" });
  });

  test("a bridge refusal is reported, not thrown", async () => {
    const adapter = new PzAdapter({
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: false, error: "locked" }), { status: 409 }),
    });

    const result = await adapter.invoke("door_toggle", { objectKey: "door:1,2,0:3" }, new AbortController().signal);

    expect(result.ok).toBe(false);
    expect(result.error).toContain("locked");
  });

  test("an unknown syscall fails loudly and locally", async () => {
    const adapter = new PzAdapter({ fetchImpl: bridge({}, []) });
    const result = await adapter.invoke("teleport", {}, new AbortController().signal);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("unknown syscall");
  });

  test("nav_head and combat_stance normalize Chinese compass names to bridge compass letters", async () => {
    const calls: RecordedCall[] = [];
    const adapter = new PzAdapter({
      fetchImpl: bridge({ "/ctl/intent": { ok: true, adopted: true } }, calls),
    });
    await adapter.invoke("nav_head", { dir: "东北", dist: 16, wait: false }, new AbortController().signal);
    await adapter.invoke("combat_stance", { stance: "peel_retreat", params: { dir: "西南" }, wait: false }, new AbortController().signal);
    expect((calls[0]?.body as { anchor?: { dir?: string } })?.anchor?.dir).toBe("NE");
    expect((calls[1]?.body as { params?: { dir?: string } })?.params?.dir).toBe("SW");
  });

  test("ui_action forwards generic click_button / close / set_speed to POST /ui/action", async () => {
    const calls: RecordedCall[] = [];
    const adapter = new PzAdapter({
      fetchImpl: bridge({ "/ui/action": { ok: true, action: "click_button", windowStillVisible: false } }, calls),
    });
    const res = await adapter.invoke(
      "ui_action",
      { action: "click_button", windowId: "ISModalDialog#0", internal: "YES" },
      new AbortController().signal,
    );
    expect(res.ok).toBe(true);
    expect(calls[0]?.url.endsWith("/ui/action")).toBe(true);
    expect(calls[0]?.body).toEqual({ action: "click_button", windowId: "ISModalDialog#0", internal: "YES" });
  });
});

test("nav_head forwards onThreat and maxDetours to /ctl/intent", async () => {
  const seen: Array<{ url: string; body: any }> = [];
  const adapter = new PzAdapter({
    baseUrl: "http://bridge.test",
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      seen.push({ url: String(url), body });
      return new Response(JSON.stringify({ ok: true, accepted: true, seq: 1 }), { status: 200 });
    },
  });
  const res = await adapter.invoke(
    "nav_head",
    { dir: "W", dist: 16, run: false, onThreat: "fight_single", maxDetours: 4, wait: false },
    new AbortController().signal,
  );
  expect(res.ok).toBe(true);
  expect(seen[0]?.body?.params?.onThreat).toBe("fight_single");
  expect(seen[0]?.body?.params?.maxDetours).toBe(4);
});

test("clear_pocket releases as calm instead of renewing forever once the pocket is empty and idle", async () => {
  let polls = 0;
  const releasedReasons: string[] = [];
  const adapter = new PzAdapter({
    baseUrl: "http://bridge.test",
    pollMs: 10,
    renewMs: 5000,
    clearPocketCalmMs: 30,
    fetchImpl: async (url, init) => {
      const p = new URL(String(url)).pathname;
      if (p === "/ctl/intent") {
        return new Response(JSON.stringify({ ok: true, accepted: true, seq: 7 }), { status: 200 });
      }
      if (p === "/ctl/release") {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (typeof body.reason === "string") releasedReasons.push(body.reason);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (p === "/ctl/state") {
        polls += 1;
        const fighting = polls <= 2;
        return new Response(
          JSON.stringify({
            ok: true,
            seq: 100 + polls,
            intent: { seq: 7, kind: "combat", stance: "clear_pocket" },
            combat: { stance: "clear_pocket", phaseName: fighting ? "engage" : "idle", fused: false },
            pocket: { standing: 1, prone: 0, nearestStanding: fighting ? 2.5 : 12.2 },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    },
  });

  const res = await adapter.invoke(
    "combat_stance",
    { stance: "clear_pocket", params: { maxEngaged: 1, staminaFloor: 0.3 } },
    new AbortController().signal,
  );
  expect(res.ok).toBe(true);
  expect((res.data as { reason?: string })?.reason).toBe("calm");
  expect(releasedReasons).toEqual(["calm"]);
  expect(polls).toBeGreaterThanOrEqual(3);
});

test("humanGuard: false injects humanGuard: false into nav and combat intent params unless explicitly overridden", async () => {
  const calls: RecordedCall[] = [];
  const adapter = new PzAdapter({
    humanGuard: false,
    fetchImpl: bridge({ "/ctl/intent": { ok: true, accepted: true } }, calls),
  });

  await adapter.invoke("nav_goto", { x: 1, y: 2, wait: false }, new AbortController().signal);
  await adapter.invoke("nav_head", { dir: "N", dist: 5, wait: false }, new AbortController().signal);
  await adapter.invoke("nav_approach", { x: 3, y: 4, wait: false }, new AbortController().signal);
  await adapter.invoke("nav_room", { roomName: "kitchen", wait: false }, new AbortController().signal);
  await adapter.invoke("nav_enter", { buildingDefId: 7, wait: false }, new AbortController().signal);
  await adapter.invoke("combat_stance", { stance: "clear_pocket", wait: false }, new AbortController().signal);
  await adapter.invoke("nav_goto", { x: 1, y: 2, humanGuard: true, wait: false }, new AbortController().signal);

  expect(calls).toHaveLength(7);
  for (let i = 0; i < 6; i++) {
    expect((calls[i]?.body?.params as { humanGuard?: boolean })?.humanGuard).toBe(false);
  }
  expect((calls[6]?.body?.params as { humanGuard?: boolean })?.humanGuard).toBe(true);
});

test("interact_menu routes to POST /interact/options and returns options tree", async () => {
  const calls: RecordedCall[] = [];
  const adapter = new PzAdapter({
    fetchImpl: bridge(
      {
        "/interact/options": {
          ok: true,
          digest: "abc123",
          count: 1,
          options: [{ text: "Eat", path: [0], available: true }],
        },
      },
      calls,
    ),
  });

  const res = await adapter.invoke(
    "interact_menu",
    { target: { kind: "item", itemId: 42 }, maxDepth: 2 },
    new AbortController().signal,
  );

  expect(res.ok).toBe(true);
  expect(calls[0]?.method).toBe("POST");
  expect(calls[0]?.url.endsWith("/interact/options")).toBe(true);
  expect(calls[0]?.body).toEqual({ target: { kind: "item", itemId: 42 }, maxDepth: 2 });
  expect((res.data as { digest?: string })?.digest).toBe("abc123");
});

test("skipTos posts to POST /debug/skip_tos and returns ok/note", async () => {
  const calls: RecordedCall[] = [];
  const adapter = new PzAdapter({
    fetchImpl: bridge({ "/debug/skip_tos": { ok: true, note: "tos_accepted" } }, calls),
  });

  const res = await adapter.skipTos();

  expect(res).toEqual({ ok: true, note: "tos_accepted" });
  expect(calls[0]?.method).toBe("POST");
  expect(calls[0]?.url.endsWith("/debug/skip_tos")).toBe(true);
  expect(calls[0]?.body).toEqual({});
});

test("clickToStart returns stillLoading: true without throwing on timeout or network error", async () => {
  const timeoutAdapter = new PzAdapter({
    timeoutMs: 20,
    fetchImpl: async () => {
      throw new Error("socket hang up");
    },
  });

  const res = await timeoutAdapter.clickToStart();
  expect(res.ok).toBe(false);
  expect(res.stillLoading).toBe(true);
  expect(res.note).toContain("socket hang up");
});
