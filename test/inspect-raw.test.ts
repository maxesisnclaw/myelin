import { describe, expect, test } from "bun:test";
import { inspectRaw, parsePath } from "../src/core/inspect-raw";

const raw = {
  state: {
    name: "Tester",
    injuries: [{ part: "Hand_L", bleeding: true }, { part: "Neck", bleeding: false }],
  },
  inventory: {
    items: Array.from({ length: 30 }, (_value, index) => ({ id: index, name: `item-${index}` })),
  },
  blob: { text: "x".repeat(6000) },
};

describe("parsePath", () => {
  test("walks dot fields, indices and ranges", () => {
    expect(parsePath("inventory.items[0..5]")).toEqual([
      { kind: "key", name: "inventory" },
      { kind: "key", name: "items" },
      { kind: "index", from: 0, to: 5 },
    ]);
    expect(parsePath("a[2]")).toEqual([
      { kind: "key", name: "a" },
      { kind: "index", from: 2, to: 2 },
    ]);
  });

  test("refuses a backwards range", () => {
    expect(() => parsePath("items[5..1]")).toThrow(/backwards/);
  });
});

describe("inspectRaw", () => {
  test("an empty path returns top-level keys and types", () => {
    const result = inspectRaw(raw, "");
    expect(result.found).toBe(true);
    expect(result.keys?.map((entry) => entry.key)).toEqual(["state", "inventory", "blob"]);
    expect(result.keys?.[0]?.type).toBe("object");
  });

  test("drills into nested fields and a range", () => {
    const injuries = inspectRaw(raw, "state.injuries");
    expect(injuries.found).toBe(true);
    expect(injuries.length).toBe(2);

    const slice = inspectRaw(raw, "inventory.items[0..2]");
    expect(slice.found).toBe(true);
    expect(Array.isArray(slice.value)).toBe(true);
    expect((slice.value as unknown[]).length).toBe(3);
  });

  test("truncates a large array and says how many there were", () => {
    const result = inspectRaw(raw, "inventory.items");
    expect(result.length).toBe(30);
    expect((result.value as unknown[]).length).toBe(20);
    expect(result.note).toBe("showing first 20 of 30 items");
  });

  test("summarizes an oversized object by its keys", () => {
    const result = inspectRaw(raw, "blob");
    expect(result.found).toBe(true);
    expect(result.value).toBeUndefined();
    expect(result.note).toContain("bytes");
  });

  test("reports a missing field with the available ones", () => {
    const result = inspectRaw(raw, "state.missing");
    expect(result.found).toBe(false);
    expect(result.error).toContain("no field");
    expect(result.error).toContain("name");
  });

  test("reports an index outside the array", () => {
    const result = inspectRaw(raw, "state.injuries[9]");
    expect(result.found).toBe(false);
    expect(result.error).toContain("outside");
  });
});
