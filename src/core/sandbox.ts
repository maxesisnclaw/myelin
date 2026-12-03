/**
 * The soft layer runs here: plain JavaScript modules in a `node:vm` context with a hard 5 ms budget
 * per entry point, a JSON-only boundary, no code generation and no host objects to climb out through.
 *
 * Two gates only — both backed by real failures:
 *   1. a physical budget (5 ms) and a JSON-isolated, escape-free context;
 *   2. an anti-obfuscation floor (line length, semicolon soup, one-letter function names, compressed names).
 *
 * There is no line-count or byte-size limit on a module. Structure follows the environment's complexity.
 */
import { Script, createContext, type Context } from "node:vm";

export type ModuleKind = "lib" | "perception" | "reflex" | "skill";

export interface MindFile {
  path: string;
  code: string;
}

export interface StaticVerdict {
  ok: boolean;
  reasons: string[];
  exports: string[];
}

export class SandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxError";
  }
}

const DEFAULT_BUDGET_MS = 5;
const MAX_LINE_LENGTH = 300;
const MAX_SEMICOLONS_PER_LINE = 6;
const MIN_FUNCTION_NAME_LENGTH = 3;
const SHORT_IDENTIFIER_MIN = 10;
const SHORT_IDENTIFIER_RATIO = 0.35;

const MODULE_KINDS: ModuleKind[] = ["lib", "perception", "reflex", "skill"];

export function moduleKindOf(path: string): ModuleKind | null {
  const normalized = path.replace(/\\/g, "/");
  if (/^lib\/[A-Za-z0-9_-]+\.js$/.test(normalized)) return "lib";
  if (/^perception\/[A-Za-z0-9_-]+\.js$/.test(normalized)) return "perception";
  if (/^reflex\/[A-Za-z0-9_-]+\.js$/.test(normalized)) return "reflex";
  if (/^skills\/[A-Za-z0-9_-]+\.js$/.test(normalized)) return "skill";
  return null;
}

const FORBIDDEN: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "require", pattern: /\brequire\b/ },
  { label: "import", pattern: /\bimport\b/ },
  { label: "process", pattern: /\bprocess\b/ },
  { label: "eval", pattern: /\beval\b/ },
  { label: "Function", pattern: /\bFunction\b/ },
  { label: "globalThis", pattern: /\bglobalThis\b/ },
  { label: "global", pattern: /\bglobal\b/ },
  { label: "fetch", pattern: /\bfetch\b/ },
  { label: "Bun", pattern: /\bBun\b/ },
  { label: "Deno", pattern: /\bDeno\b/ },
  { label: "Buffer", pattern: /\bBuffer\b/ },
  { label: "Proxy", pattern: /\bProxy\b/ },
  { label: "Reflect", pattern: /\bReflect\b/ },
  { label: "constructor", pattern: /\bconstructor\b/ },
  { label: "__proto__", pattern: /__proto__/ },
  { label: "prototype", pattern: /\bprototype\b/ },
  { label: "Date", pattern: /\bDate\b/ },
  { label: "Promise", pattern: /\bPromise\b/ },
  { label: "async", pattern: /\basync\b/ },
  { label: "await", pattern: /\bawait\b/ },
  { label: "setTimeout", pattern: /\bsetTimeout\b/ },
  { label: "setInterval", pattern: /\bsetInterval\b/ },
  { label: "while(true)", pattern: /\bwhile\s*\(\s*true\s*\)/ },
  { label: "for(;;)", pattern: /\bfor\s*\(\s*;\s*;\s*\)/ },
];

const KEYWORDS = new Set([
  "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do",
  "else", "export", "extends", "finally", "for", "function", "if", "in", "instanceof", "let", "new",
  "return", "super", "switch", "this", "throw", "try", "typeof", "var", "void", "while", "with",
  "yield", "true", "false", "null", "undefined", "of",
]);

const SHORT_IDENTIFIER_WHITELIST = new Set([
  "i", "j", "k", "n", "m", "x", "y", "z", "dx", "dy", "dz", "dt", "vx", "vy", "id", "ok", "to", "at",
  "hp", "ms", "ax", "ay", "px", "py", "fn", "it",
]);

interface ScanState {
  mode: "code" | "line" | "block" | "single" | "double" | "template";
  depth: number;
}

interface Scanned {
  /** Source with comments replaced by spaces; strings are kept as written. */
  noComments: string;
  /** Source with comments and string contents replaced by spaces; identifiers survive. */
  skeleton: string;
}

function scan(code: string): Scanned {
  const plain: string[] = [];
  const skeleton: string[] = [];
  const stack: ScanState[] = [{ mode: "code", depth: 0 }];
  let index = 0;

  const current = (): ScanState => stack[stack.length - 1]!;
  const emit = (plainText: string, skeletonText: string): void => {
    plain.push(plainText);
    skeleton.push(skeletonText);
  };

  while (index < code.length) {
    const state = current();
    const char = code[index]!;
    const next = code[index + 1];

    if (state.mode === "code") {
      if (char === "/" && next === "/") {
        stack.push({ mode: "line", depth: 0 });
        emit("  ", "  ");
        index += 2;
        continue;
      }
      if (char === "/" && next === "*") {
        stack.push({ mode: "block", depth: 0 });
        emit("  ", "  ");
        index += 2;
        continue;
      }
      if (char === "'") {
        stack.push({ mode: "single", depth: 0 });
        emit(char, char);
        index += 1;
        continue;
      }
      if (char === '"') {
        stack.push({ mode: "double", depth: 0 });
        emit(char, char);
        index += 1;
        continue;
      }
      if (char === "`") {
        stack.push({ mode: "template", depth: 0 });
        emit(char, char);
        index += 1;
        continue;
      }
      if (char === "{") {
        state.depth += 1;
      } else if (char === "}") {
        if (state.depth === 0 && stack.length > 1) {
          stack.pop();
          emit("}", " ");
          index += 1;
          continue;
        }
        if (state.depth > 0) state.depth -= 1;
      }
      emit(char, char);
      index += 1;
      continue;
    }

    if (state.mode === "line") {
      if (char === "\n") {
        stack.pop();
        emit("\n", "\n");
      } else {
        emit(" ", " ");
      }
      index += 1;
      continue;
    }

    if (state.mode === "block") {
      if (char === "*" && next === "/") {
        stack.pop();
        emit("  ", "  ");
        index += 2;
        continue;
      }
      emit(char === "\n" ? "\n" : " ", char === "\n" ? "\n" : " ");
      index += 1;
      continue;
    }

    if (state.mode === "template") {
      if (char === "\\" && next !== undefined) {
        emit(char + next, "  ");
        index += 2;
        continue;
      }
      if (char === "`") {
        stack.pop();
        emit(char, char);
        index += 1;
        continue;
      }
      if (char === "$" && next === "{") {
        stack.push({ mode: "code", depth: 0 });
        emit("${", "${");
        index += 2;
        continue;
      }
      emit(char === "\n" ? "\n" : " ", char === "\n" ? "\n" : " ");
      index += 1;
      continue;
    }

    const quote = state.mode === "single" ? "'" : '"';
    if (char === "\\" && next !== undefined) {
      emit(char + next, "  ");
      index += 2;
      continue;
    }
    if (char === quote) {
      stack.pop();
      emit(char, char);
      index += 1;
      continue;
    }
    emit(char, char === "\n" ? "\n" : " ");
    index += 1;
  }

  return { noComments: plain.join(""), skeleton: skeleton.join("") };
}

function countChar(line: string, char: string): number {
  let total = 0;
  for (const current of line) {
    if (current === char) total += 1;
  }
  return total;
}

export interface TransformedModule {
  body: string;
  exports: string[];
}

/**
 * `export function foo` / `export function* run` / `export const NAME` become plain declarations,
 * and the loader publishes each declared name on `module.exports`. Any other export form is refused.
 */
export function transformModule(code: string): TransformedModule {
  const exports: string[] = [];
  const body = code.replace(
    /^([ \t]*)export[ \t]+(function\*?|const|let|var)[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)/gm,
    (_match, indent: string, keyword: string, name: string) => {
      exports.push(name);
      return `${indent}${keyword} ${name}`;
    },
  );
  if (/^[ \t]*export\b/m.test(body)) {
    throw new SandboxError("unsupported export syntax (only `export function`, `export function*`, `export const NAME` are allowed)");
  }
  return { body, exports };
}

export function checkModuleStatic(code: string, kind: ModuleKind): StaticVerdict {
  const reasons: string[] = [];
  if (typeof code !== "string" || code.trim().length === 0) {
    return { ok: false, reasons: ["module is empty"], exports: [] };
  }

  const { noComments, skeleton } = scan(code);

  noComments.split("\n").forEach((line, offset) => {
    const visible = line.trimEnd();
    if (visible.length > MAX_LINE_LENGTH) {
      reasons.push(`line ${offset + 1} is ${visible.length} characters after comments are removed (limit ${MAX_LINE_LENGTH})`);
    }
    const semicolons = countChar(visible, ";");
    if (semicolons > MAX_SEMICOLONS_PER_LINE) {
      reasons.push(`line ${offset + 1} has ${semicolons} semicolons (limit ${MAX_SEMICOLONS_PER_LINE})`);
    }
  });

  for (const rule of FORBIDDEN) {
    if (rule.pattern.test(skeleton)) reasons.push(`forbidden token: ${rule.label}`);
  }

  const functionPattern = /\bfunction\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;
  let functionMatch: RegExpExecArray | null;
  while ((functionMatch = functionPattern.exec(skeleton)) !== null) {
    const name = functionMatch[1]!;
    if (name.length < MIN_FUNCTION_NAME_LENGTH) {
      reasons.push(`function name \`${name}\` is shorter than ${MIN_FUNCTION_NAME_LENGTH} characters`);
    }
  }

  const identifierPattern = /[A-Za-z_$][A-Za-z0-9_$]*/g;
  let identifierMatch: RegExpExecArray | null;
  let totalIdentifiers = 0;
  let shortIdentifiers = 0;
  while ((identifierMatch = identifierPattern.exec(skeleton)) !== null) {
    const name = identifierMatch[0];
    const previous = identifierMatch.index > 0 ? skeleton[identifierMatch.index - 1] : undefined;
    if (previous !== undefined && /[A-Za-z0-9_$]/.test(previous)) continue;
    if (KEYWORDS.has(name)) continue;
    if (previous === ".") continue;
    totalIdentifiers += 1;
    if (name.length <= 2 && !SHORT_IDENTIFIER_WHITELIST.has(name)) shortIdentifiers += 1;
  }
  if (
    shortIdentifiers >= SHORT_IDENTIFIER_MIN &&
    totalIdentifiers > 0 &&
    shortIdentifiers / totalIdentifiers > SHORT_IDENTIFIER_RATIO
  ) {
    reasons.push(
      `compressed identifiers: ${shortIdentifiers} of ${totalIdentifiers} names are 1-2 letters (limit ${SHORT_IDENTIFIER_MIN} names and ${Math.round(SHORT_IDENTIFIER_RATIO * 100)}%)`,
    );
  }

  let transformed: TransformedModule = { body: code, exports: [] };
  try {
    transformed = transformModule(code);
  } catch (error) {
    reasons.push(error instanceof Error ? error.message : String(error));
  }

  if (kind === "perception" && !transformed.exports.includes("project")) {
    reasons.push("a perception module must export `function project(raw)`");
  }
  if (kind === "reflex" && !transformed.exports.includes("step")) {
    reasons.push("a reflex module must export `function step(view, raw, mem)`");
  }
  if (kind === "skill" && !transformed.exports.includes("run")) {
    reasons.push("a skill module must export `function* run(params, ctx)`");
  }
  if (kind === "skill" && !transformed.exports.includes("SKILL_META")) {
    reasons.push("a skill module must export `const SKILL_META`");
  }

  return { ok: reasons.length === 0, reasons, exports: transformed.exports };
}

const HARDEN = `(() => {
  const keep = ["abs", "ceil", "floor", "round", "trunc", "sign", "min", "max", "pow", "sqrt", "hypot", "exp", "log", "sin", "cos", "tan", "asin", "acos", "atan", "atan2"];
  const safeMath = { PI: Math.PI, E: Math.E };
  for (const name of keep) safeMath[name] = Math[name];
  Object.freeze(safeMath);
  Object.defineProperty(globalThis, "Math", { value: safeMath, writable: false, configurable: false });
  const banned = ["Function", "eval", "Promise", "Date", "Proxy", "Reflect", "process", "Buffer", "fetch", "Bun", "Deno", "require", "setTimeout", "setInterval", "setImmediate", "WebAssembly", "SharedArrayBuffer", "Atomics"];
  for (const name of banned) {
    try { delete globalThis[name]; } catch (error) { }
  }
})();`;

const BOOTSTRAP = `
globalThis.__modules = {};
globalThis.__lib = {};
globalThis.__gens = {};
globalThis.__rawJson = "null";
globalThis.__viewJson = "null";
globalThis.__input = "null";
globalThis.__load = function (factory) {
  const module = { exports: {} };
  factory.call(undefined, module, module.exports, globalThis.__lib);
  return module.exports;
};
globalThis.__merge = function (target, source) {
  for (const key of Object.keys(source)) target[key] = source[key];
  return target;
};
globalThis.__makeCtx = function () {
  return {
    raw: function () { return JSON.parse(globalThis.__rawJson); },
    view: function () { return JSON.parse(globalThis.__viewJson); },
    call: function (name, params) {
      return { kind: "syscall", name: String(name), params: JSON.parse(JSON.stringify(params === undefined ? {} : params)) };
    },
    emit: function (text, kind) {
      return { kind: "toast", text: String(text), toastKind: kind === undefined ? "info" : String(kind) };
    },
    done: function (summary) {
      return { kind: "done", summary: summary === undefined ? "" : String(summary) };
    }
  };
};
`;

type VmContext = Context;
type VmGlobals = Record<string, unknown>;

function buildFactory(transformed: TransformedModule): string {
  const assignments = transformed.exports
    .map((name) => `module.exports[${JSON.stringify(name)}] = ${name};`)
    .join("\n");
  return `(function (module, exports, lib) {\n"use strict";\n${transformed.body}\n${assignments}\n})`;
}

function isTimeout(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ERR_SCRIPT_EXECUTION_TIMEOUT"
  );
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function cloneJson<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface SkillCursor {
  readonly name: string;
  advance(input: unknown): { done: boolean; value: unknown };
  dispose(): void;
}

export class MindSandbox {
  private readonly context: VmContext;
  private readonly globals: VmGlobals;
  private readonly budgetMs: number;
  private readonly modules = new Map<string, Record<string, unknown>>();
  private readonly files: readonly MindFile[];
  private skillCount = 0;
  private lastRaw: unknown = null;
  private lastView: unknown = null;

  constructor(files: readonly MindFile[], budgetMs: number = DEFAULT_BUDGET_MS) {
    this.files = files;
    this.budgetMs = budgetMs;
    this.globals = {};
    this.context = createContext(this.globals, {
      name: "myelin-mind",
      codeGeneration: { strings: false, wasm: false },
    });
    this.runScript(HARDEN, this.budgetMs, "hardening");
    this.runScript(BOOTSTRAP, this.budgetMs, "bootstrap");

    const seen = new Set<string>();
    for (const file of files) {
      const normalized = file.path.replace(/\\/g, "/");
      if (seen.has(normalized)) throw new SandboxError(`duplicate module path: ${normalized}`);
      seen.add(normalized);
      if (moduleKindOf(normalized) === null) throw new SandboxError(`module outside the soft-layer contract: ${normalized}`);
    }

    const libFiles = files
      .filter((file) => moduleKindOf(file.path.replace(/\\/g, "/")) === "lib")
      .sort((left, right) => left.path.localeCompare(right.path));
    for (const file of libFiles) {
      const normalizedPath = file.path.replace(/\\/g, "/");
      const moduleName = normalizedPath.slice("lib/".length, -".js".length);
      const exported = this.load(file, "lib");
      this.globals.__lastExports = exported;
      this.globals.__libName = moduleName;
      this.runScript("globalThis.__merge(globalThis.__lib, globalThis.__lastExports)", this.budgetMs, `${file.path}#merge`);
      this.runScript(
        "if (!(globalThis.__libName in globalThis.__lib)) { globalThis.__lib[globalThis.__libName] = Object.freeze(globalThis.__lastExports); }",
        this.budgetMs,
        `${file.path}#namespace`,
      );
      this.modules.set(normalizedPath, exported);
    }
    this.runScript("Object.freeze(globalThis.__lib)", this.budgetMs, "freeze-lib");

    const laterFiles = files.filter((file) => moduleKindOf(file.path.replace(/\\/g, "/")) !== "lib");
    for (const file of laterFiles) {
      const kind = moduleKindOf(file.path.replace(/\\/g, "/"))!;
      this.modules.set(file.path.replace(/\\/g, "/"), this.load(file, kind));
    }
  }

  private runScript(source: string, timeout: number, filename: string): unknown {
    try {
      return new Script(source, { filename }).runInContext(this.context, { timeout });
    } catch (error) {
      if (isTimeout(error)) throw new SandboxError(`${filename}: execution exceeded ${timeout} ms`);
      throw new SandboxError(`${filename}: ${describeError(error)}`);
    }
  }

  private load(file: MindFile, kind: ModuleKind): Record<string, unknown> {
    const path = file.path.replace(/\\/g, "/");
    const verdict = checkModuleStatic(file.code, kind);
    if (!verdict.ok) throw new SandboxError(`${path}: ${verdict.reasons.join("; ")}`);
    const factory = this.runScript(buildFactory(transformModule(file.code)), this.budgetMs, path);
    if (typeof factory !== "function") throw new SandboxError(`${path}: module did not compile to a function`);
    this.globals.__factory = factory;
    const exported = this.runScript("globalThis.__load(globalThis.__factory)", this.budgetMs, `${path}#load`);
    if (typeof exported !== "object" || exported === null) {
      throw new SandboxError(`${path}: module did not export an object`);
    }
    this.globals.__modulePath = path;
    this.globals.__lastExports = exported;
    this.runScript(
      "globalThis.__modules[globalThis.__modulePath] = globalThis.__lastExports",
      this.budgetMs,
      `${path}#publish`,
    );
    return exported as Record<string, unknown>;
  }

  private setSnapshot(raw: unknown, view: unknown): void {
    this.globals.__rawJson = JSON.stringify(raw === undefined ? null : raw);
    this.globals.__viewJson = JSON.stringify(view === undefined ? null : view);
  }

  private requireModule(path: string, exportName: string): (...args: unknown[]) => unknown {
    const exported = this.modules.get(path);
    if (exported === undefined) throw new SandboxError(`no module loaded at ${path}`);
    const fn = exported[exportName];
    if (typeof fn !== "function") throw new SandboxError(`${path} does not export a function named ${exportName}`);
    return fn as (...args: unknown[]) => unknown;
  }

  runPerception(raw: unknown): unknown {
    this.setSnapshot(raw, this.lastView);
    this.lastRaw = cloneJson(raw);
    this.globals.__input = JSON.stringify([raw === undefined ? null : raw]);
    const view = this.runScript(
      'globalThis.__modules["perception/view.js"].project.apply(undefined, JSON.parse(globalThis.__input))',
      this.budgetMs,
      "perception/view.js#project",
    );
    const cloned = cloneJson(view);
    this.lastView = cloned;
    return cloned;
  }

  runReflex(slot: string, view: unknown, raw: unknown, mem: Record<string, unknown>): unknown {
    const path = `reflex/${slot}.js`;
    this.requireModule(path, "step");
    this.setSnapshot(raw, view);
    this.globals.__input = JSON.stringify([view === undefined ? null : view, raw === undefined ? null : raw, mem]);
    const decision = this.runScript(
      `globalThis.__modules[${JSON.stringify(path)}].step.apply(undefined, JSON.parse(globalThis.__input))`,
      this.budgetMs,
      `${path}#step`,
    );
    return cloneJson(decision);
  }

  hasReflex(slot: string): boolean {
    return this.modules.has(`reflex/${slot}.js`);
  }

  skillNames(): string[] {
    return [...this.modules.keys()]
      .filter((path) => path.startsWith("skills/"))
      .map((path) => path.slice("skills/".length, -".js".length))
      .sort();
  }

  skillMeta(name: string): unknown {
    const path = `skills/${name}.js`;
    this.requireModule(path, "run");
    const exported = this.modules.get(path)!;
    return cloneJson(exported.SKILL_META);
  }

  createSkill(name: string, params: Record<string, unknown>): SkillCursor {
    const path = `skills/${name}.js`;
    this.requireModule(path, "run");
    this.skillCount += 1;
    const id = `skill-${this.skillCount}`;
    this.globals.__input = JSON.stringify(params ?? {});
    this.runScript(
      `globalThis.__gens[${JSON.stringify(id)}] = globalThis.__modules[${JSON.stringify(path)}].run.call(undefined, JSON.parse(globalThis.__input), globalThis.__makeCtx())`,
      this.budgetMs,
      `${path}#start`,
    );
    return {
      name,
      advance: (input: unknown) => this.advanceSkill(id, path, input),
      dispose: () => this.disposeSkill(id),
    };
  }

  private advanceSkill(id: string, path: string, input: unknown): { done: boolean; value: unknown } {
    this.globals.__input = JSON.stringify(input === undefined ? null : input);
    const step = this.runScript(
      `globalThis.__gens[${JSON.stringify(id)}].next(JSON.parse(globalThis.__input))`,
      this.budgetMs,
      `${path}#next`,
    ) as { done?: unknown; value?: unknown } | undefined;
    if (step === undefined || typeof step !== "object") throw new SandboxError(`${path}: generator returned no step`);
    return { done: Boolean(step.done), value: cloneJson(step.value) };
  }

  private disposeSkill(id: string): void {
    try {
      this.runScript(`delete globalThis.__gens[${JSON.stringify(id)}]`, this.budgetMs, "skill-dispose");
    } catch (error) {
      if (!(error instanceof SandboxError)) throw error;
    }
  }

  snapshot(): { raw: unknown; view: unknown } {
    return { raw: this.lastRaw, view: this.lastView };
  }

  reloadableFiles(): MindFile[] {
    return this.files.map((file) => ({ path: file.path, code: file.code }));
  }
}

export function loadMindSandbox(files: readonly MindFile[], budgetMs: number = DEFAULT_BUDGET_MS): MindSandbox {
  return new MindSandbox(files, budgetMs);
}

/**
 * Full-load smoke check used before a soft-layer change is committed: every module compiles and runs,
 * perception projects an empty world, each reflex answers it, and each skill reaches its first step.
 */
export function assertSandboxLoads(files: readonly MindFile[], budgetMs: number = DEFAULT_BUDGET_MS): MindSandbox {
  const sandbox = loadMindSandbox(files, budgetMs);
  const raw: Record<string, unknown> = {};
  const view = sandbox.runPerception(raw);
  const memory: Record<string, unknown> = {};

  for (const slot of ["guard", "tactics", "motion", "idle"]) {
    if (sandbox.hasReflex(slot)) sandbox.runReflex(slot, view, raw, memory);
  }
  for (const name of sandbox.skillNames()) {
    const cursor = sandbox.createSkill(name, {});
    try {
      cursor.advance(undefined);
    } finally {
      cursor.dispose();
    }
  }
  return sandbox;
}

export { MODULE_KINDS };
