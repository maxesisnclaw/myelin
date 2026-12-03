import { describe, expect, test } from "bun:test";
import { SandboxError, checkModuleStatic, loadMindSandbox, type MindFile } from "../src/core/sandbox";

const lib: MindFile = {
  path: "lib/math.js",
  code: "export function double(value) {\n  return value * 2;\n}\n",
};

const perception: MindFile = {
  path: "perception/view.js",
  code:
    "export function project(raw) {\n" +
    "  const state = (raw && raw.state) || {};\n" +
    "  return { summaryText: \"hp \" + String(state.health), signals: { doubled: lib.double(2) } };\n" +
    "}\n",
};

const reflex: MindFile = {
  path: "reflex/guard.js",
  code: "export function step(view, raw, mem) {\n  return { interrupt: false, action: null, reason: String((view && view.signals && view.signals.doubled) || 0) };\n}\n",
};

function files(extra: MindFile[] = []): MindFile[] {
  return [lib, perception, reflex, ...extra];
}

describe("checkModuleStatic", () => {
  test("refuses every escape hatch in the contract", () => {
    const samples: Array<[string, string]> = [
      ["require", 'const value = require("fs");'],
      ["import", 'import value from "fs";'],
      ["process", "const value = process.pid;"],
      ["eval", "const value = eval(\"1\");"],
      ["Function", "const value = Function(\"return 1\");"],
      ["globalThis", "const value = globalThis;"],
      ["fetch", "const value = fetch;"],
      ["Buffer", "const value = Buffer;"],
      ["constructor", "const value = ({}).constructor;"],
      ["__proto__", "const value = {}; value.__proto__ = null;"],
      ["Date", "const value = Date.now();"],
      ["Promise", "const value = Promise;"],
      ["async", "async function value() { return 1; }"],
      ["await", "function value() { await 1; }"],
      ["setTimeout", "setTimeout(function () {}, 1);"],
      ["while(true)", "while (true) { }"],
      ["for(;;)", "for (;;) { }"],
    ];
    for (const [label, code] of samples) {
      const verdict = checkModuleStatic(code, "lib");
      expect(verdict.ok).toBe(false);
      expect(verdict.reasons.join(" ")).toContain(label);
    }
  });

  test("a long comment is not a long line", () => {
    const comment = `// ${"x".repeat(400)}\n`;
    const verdict = checkModuleStatic(`${comment}export function value() {\n  return 1;\n}\n`, "lib");
    expect(verdict.ok).toBe(true);
  });

  test("refuses one line over 300 characters after comments are removed", () => {
    const verdict = checkModuleStatic(`export const text = "${"a".repeat(320)}";\n`, "lib");
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("300");
  });

  test("refuses semicolon soup", () => {
    const verdict = checkModuleStatic("const a = 1; const b = 2; const c = 3; const d = 4; const e = 5; const f = 6; const g = 7;\n", "lib");
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("semicolons");
  });

  test("refuses one-letter function names", () => {
    const verdict = checkModuleStatic("export function ab(value) {\n  return value;\n}\n", "lib");
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("shorter than 3");
  });

  test("refuses a batch of compressed variable names", () => {
    const names = ["aa", "bb", "cc", "dd", "ee", "ff", "gg", "hh", "ii", "jj", "kk", "ll"];
    const declarations = names.map((name, index) => `  const ${name} = ${index};`).join("\n");
    const sum = names.join(" + ");
    const verdict = checkModuleStatic(`export function total() {\n${declarations}\n  return ${sum};\n}\n`, "lib");
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("compressed identifiers");
  });

  test("a 350-line readable module is accepted: there is no line-count gate", () => {
    const body = Array.from({ length: 350 }, (_value, index) => `  const step${index} = ${index};`).join("\n");
    const code = `export function pipeline() {\n${body}\n  return step349;\n}\n`;
    expect(code.split("\n").length).toBeGreaterThan(350);
    const verdict = checkModuleStatic(code, "lib");
    expect(verdict.ok).toBe(true);
  });
});

describe("loadMindSandbox", () => {
  test("loads lib modules first and lets other modules call them", () => {
    const sandbox = loadMindSandbox(files());
    const view = sandbox.runPerception({ state: { health: 42 } }) as {
      summaryText: string;
      signals: { doubled: number };
    };
    expect(view.summaryText).toBe("hp 42");
    expect(view.signals.doubled).toBe(4);
  });

  test("keeps the 5 ms physical budget on perception and reflex entry points", () => {
    const spinner: MindFile = {
      path: "perception/view.js",
      code: "export function project(raw) {\n  for (let index = 0; index >= 0; index = index + 1) { }\n  return {};\n}\n",
    };
    const sandbox = loadMindSandbox([spinner]);
    expect(() => sandbox.runPerception({})).toThrow(SandboxError);
    expect(() => sandbox.runPerception({})).toThrow(/exceeded 5 ms/);
  });

  test("returns plain JSON across the boundary", () => {
    const sandbox = loadMindSandbox(files());
    const view = sandbox.runPerception({ state: { health: 7 } }) as Record<string, unknown>;
    expect(Object.getPrototypeOf(view)).toBe(Object.prototype);
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
  });

  test("Math is present but frozen and without random", () => {
    const caller: MindFile = {
      path: "perception/view.js",
      code: "export function project(raw) {\n  return { value: Math.random() };\n}\n",
    };
    const sandbox = loadMindSandbox([caller]);
    expect(() => sandbox.runPerception({})).toThrow(SandboxError);
  });

  test("lib exports are accessible both flat (lib.fn) and by module namespace (lib.name.fn)", () => {
    const sandbox = loadMindSandbox([
      { path: "lib/flee.js", code: "export function pickDir() { return 'NW'; }\n" },
      {
        path: "perception/view.js",
        code: "export function project(raw) { return { flat: lib.pickDir(), ns: lib.flee.pickDir() }; }\n",
      },
    ]);
    const view = sandbox.runPerception({}) as { flat: string; ns: string };
    expect(view).toEqual({ flat: "NW", ns: "NW" });
  });
});
