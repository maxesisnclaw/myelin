import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PzAdapter } from "../src/adapters/pz/pz-adapter";
import {
  attachLandmarks,
  compassFrom,
  directionText,
  extractLandmarks,
  landmarkKindOf,
  nearbyLandmarks,
  parseObjectsLua,
} from "../src/adapters/pz/pz-landmarks";

/** Two rectangles of one fire station, one police station, one clinic, and the anonymous zones a map is mostly made of. */
const OBJECTS_LUA = `objects = {
  { name = "", type = "Nav", x = 0, y = 0, z = 0, width = 8, height = 234 },
  { name = "", type = "TownZone", x = 12541, y = 1090, z = 0, width = 32, height = 58 },
  { name = "FireDept", type = "ZombiesType", x = 2075, y = 6246, z = 0, width = 20, height = 18 },
  { name = "fire", type = "ParkingStall", x = 2082, y = 6268, z = 0, width = 12, height = 6 },
  { name = "PoliceStation", type = "ZombiesType", x = 2400, y = 6100, z = 0, width = 18, height = 16 },
  { name = "Doctor", type = "ZombiesType", x = 2450, y = 6300, z = 0, width = 10, height = 10 },
  { name = "Muldraugh, KY", type = "TownZone", x = 2200, y = 6200, z = 0, width = 300, height = 300 },
}`;

function zone(name: string, x: number, y: number, width = 10, height = 10) {
  return { name, type: "ZombiesType", x, y, z: 0, width, height };
}

describe("parseObjectsLua", () => {
  test("reads every zone block, including the unnamed ones, in file order", () => {
    const zones = parseObjectsLua(OBJECTS_LUA);
    expect(zones).toHaveLength(7);
    expect(zones[0]).toEqual({ name: "", type: "Nav", x: 0, y: 0, z: 0, width: 8, height: 234 });
    expect(zones[3]?.name).toBe("fire");
  });

  test("a file with no blocks is an empty list, never a throw", () => {
    expect(parseObjectsLua("")).toEqual([]);
    expect(parseObjectsLua("objects = {\n}")).toEqual([]);
  });
});

describe("extractLandmarks", () => {
  test("merges one place's rectangles into one point and keeps one entry per kind", () => {
    const landmarks = extractLandmarks(parseObjectsLua(OBJECTS_LUA));
    const fire = landmarks.filter((landmark) => landmark.kind === "fire");
    expect(fire).toHaveLength(1);
    expect(fire[0]?.zones).toBe(2);
    expect(fire[0]?.id).toBe("fire-1");
    expect(fire[0]?.name).toBe("消防局");
    // the centre of the two rectangles: (2075+10, 6246+9) and (2082+6, 6268+3)
    expect(fire[0]?.x).toBe(2086.5);
    expect(fire[0]?.y).toBe(6263);
    expect(landmarks.map((landmark) => landmark.kind).sort()).toEqual(["clinic", "fire", "police"]);
  });

  test("two places of one kind far apart stay two landmarks", () => {
    const landmarks = extractLandmarks([zone("FireDept", 100, 100), zone("FireDept", 900, 900)]);
    expect(landmarks).toHaveLength(2);
    expect(landmarks.map((landmark) => landmark.id)).toEqual(["fire-1", "fire-2"]);
  });

  test("unknown zone names are not landmarks", () => {
    expect(landmarkKindOf("Vegitation")).toBeNull();
    expect(landmarkKindOf("")).toBeNull();
    expect(landmarkKindOf("GunStore")?.id).toBe("gunstore");
  });
});

describe("compass and distance", () => {
  test("the eight words use the game's own axes (y grows south)", () => {
    expect(compassFrom({ x: 0, y: 0 }, { x: 10, y: 0 })).toBe("东");
    expect(compassFrom({ x: 0, y: 0 }, { x: 10, y: 10 })).toBe("东南");
    expect(compassFrom({ x: 0, y: 0 }, { x: 0, y: 10 })).toBe("南");
    expect(compassFrom({ x: 0, y: 0 }, { x: -10, y: 0 })).toBe("西");
    expect(compassFrom({ x: 0, y: 0 }, { x: 0, y: -10 })).toBe("北");
    expect(compassFrom({ x: 0, y: 0 }, { x: -1, y: -10 })).toBe("北");
  });

  test("every kind keeps its own nearest point, so a fire station is not squeezed out by nearer same-kind places", () => {
    // three separate clinics (all > cluster reach apart), a police station, and one fire station 555 tiles out
    const landmarks = extractLandmarks([
      zone("Doctor", 10, 0),
      zone("Pharmacy", 150, 0),
      zone("Hospital", 300, 0),
      zone("PoliceStation", 400, 0),
      zone("FireDept", 550, 0),
    ]);
    const near = nearbyLandmarks(landmarks, 0, 0, { limit: 3, maxDist: 600 });
    expect(near.map((entry) => entry.landmark.kind)).toEqual(["clinic", "police", "fire"]);
    expect(near[2]?.landmark.name).toBe("消防局");
    expect(near[0]!.distance).toBeLessThan(near[1]!.distance);
    expect(near[1]!.distance).toBeLessThan(near[2]!.distance);
  });

  test("the defaults reach 600 tiles and keep at most 12, nearest first", () => {
    const landmarks = extractLandmarks([
      zone("FireDept", 590, 0),
      zone("PoliceStation", 900, 0),
    ]);
    const near = nearbyLandmarks(landmarks, 0, 0);
    expect(near.map((entry) => entry.landmark.kind)).toEqual(["fire"]);
    expect(attachLandmarks({ state: { x: 0, y: 0 } }, landmarks).landmarks).toHaveLength(1);
  });

  test("nearby landmarks are nearest first, limited and cut by reach", () => {
    const landmarks = extractLandmarks([zone("FireDept", 100, 100), zone("PoliceStation", 300, 100), zone("Doctor", 900, 900)]);
    const near = nearbyLandmarks(landmarks, 0, 0, { limit: 2, maxDist: 400 });
    expect(near).toHaveLength(2);
    expect(near[0]?.landmark.kind).toBe("fire");
    expect(near[1]?.landmark.kind).toBe("police");
    expect(near[0]?.direction).toBe("东南");
    expect(directionText(near[0]!)).toBe("东南 149 格");
  });
});

describe("attachLandmarks", () => {
  test("hangs the nearby landmarks on the raw snapshot without mutating it", () => {
    const landmarks = extractLandmarks(parseObjectsLua(OBJECTS_LUA));
    const data = { state: { x: 2080, y: 6240 }, inventory: { items: [] } };
    const attached = attachLandmarks(data, landmarks, { limit: 3 });
    expect(Object.keys(data).sort()).toEqual(["inventory", "state"]);
    const near = attached.landmarks as Array<{ kind: string; direction: string; distance: number }>;
    expect(near[0]?.kind).toBe("fire");
    expect(near[0]?.direction).toBe("南");
    expect(near[0]?.distance).toBeCloseTo(23.9, 1);
  });

  test("no coordinates means no landmarks, not a throw", () => {
    const attached = attachLandmarks({ state: {} }, extractLandmarks([zone("FireDept", 10, 10)]));
    expect(attached.landmarks).toEqual([]);
  });
});

describe("PzAdapter landmarks", () => {
  const routes: Record<string, unknown> = {
    "/state": { ok: true, name: "Tester", x: 2080, y: 6240, bodyHealth: 90 },
    "/inventory": { ok: true, items: [] },
    "/ctl/state": { ok: true, frame: 7, armed: true },
    "/sectors": { ok: true, sectors: [] },
    "/nearby/doors": { ok: true, doors: [] },
    "/containers": { ok: true, containers: [] },
    "/fences": { ok: true, fences: [] },
    "/ui/windows": { ok: true, paused: false, gameSpeed: 1, windows: [] },
      "/nearby/beds": { ok: true, beds: [] },
      "/nearby/fixtures": { ok: true, fixtures: [] },
  };

  function bridge(): (input: string, init?: RequestInit) => Promise<Response> {
    return async (url) => {
      const path = new URL(url).pathname;
      const body = routes[path] ?? { ok: false, error: "no_such_endpoint" };
      return new Response(JSON.stringify(body), { status: path in routes ? 200 : 404 });
    };
  }

  test("raw() carries the landmarks read from the map's objects.lua, once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "myelin-lua-"));
    try {
      const file = join(dir, "objects.lua");
      writeFileSync(file, OBJECTS_LUA, "utf8");
      const adapter = new PzAdapter({ fetchImpl: bridge(), objectsLuaPath: file });
      const snapshot = await adapter.raw();
      const near = snapshot.data.landmarks as Array<{ kind: string; name: string }>;
      expect(near[0]?.kind).toBe("fire");
      expect(near[0]?.name).toBe("消防局");
      expect(adapter.manual).toContain("PZ 原语手册");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing objects.lua is an empty list, not an error", async () => {
    const adapter = new PzAdapter({ fetchImpl: bridge(), objectsLuaPath: join(tmpdir(), "definitely-not-here.lua") });
    const snapshot = await adapter.raw();
    expect(snapshot.data.landmarks).toEqual([]);
  });
});
