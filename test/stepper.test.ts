import { describe, expect, test } from "bun:test";
import type { EnvironmentAdapter, RawSnapshot, SyscallResult } from "../src/core/adapter";
import { loadMindSandbox, type MindFile } from "../src/core/sandbox";
import { SkillStepper } from "../src/core/stepper";

class RecordingAdapter implements EnvironmentAdapter {
  readonly name = "recording";
  readonly syscalls = [];
  readonly calls: Array<{ name: string; params: Record<string, unknown> }> = [];

  async raw(): Promise<RawSnapshot> {
    return { t: 0, seq: 0, data: {} };
  }

  async invoke(name: string, params: Record<string, unknown>): Promise<SyscallResult> {
    this.calls.push({ name, params });
    return { ok: true, data: { echoed: name } };
  }
}

const guard: MindFile = {
  path: "reflex/guard.js",
  code:
    "export function step(view, raw, mem) {\n" +
    "  const signals = (view && view.signals) || {};\n" +
    "  if (signals.danger === true) {\n" +
    "    return { interrupt: true, reason: \"danger\", action: { name: \"nav_head\", params: { dir: \"N\", dist: 5 } } };\n" +
    "  }\n" +
    "  return { interrupt: false, action: null };\n" +
    "}\n",
};

const walkTwice: MindFile = {
  path: "skills/walk_twice.js",
  code:
    "export const SKILL_META = { name: \"walk_twice\", description: \"two hops\", params: {} };\n" +
    "export function* run(params, ctx) {\n" +
    "  yield ctx.emit(\"start\", \"info\");\n" +
    "  const first = yield ctx.call(\"nav_goto\", { x: 1, y: 2 });\n" +
    "  const second = yield ctx.call(\"nav_goto\", { x: 3, y: 4 });\n" +
    "  return ctx.done(\"moved \" + String(first.ok) + \"/\" + String(second.ok));\n" +
    "}\n",
};

function sandboxFor(danger: boolean) {
  const files = [guard, walkTwice];
  const sandbox = loadMindSandbox(files);
  return { sandbox, view: { signals: { danger } } };
}

describe("SkillStepper", () => {
  test("runs a coroutine step by step, yields toasts and feeds syscall results back", async () => {
    const { sandbox, view } = sandboxFor(false);
    const adapter = new RecordingAdapter();
    const toasts: Array<{ text: string; kind: string }> = [];
    const stepper = new SkillStepper({
      adapter,
      sandbox,
      guardCheck: () => sandbox.runReflex("guard", view, {}, {}),
      onToast: (toast) => toasts.push(toast),
    });

    const result = await stepper.execute("walk_twice", {});

    expect(result.status).toBe("done");
    expect(result.summary).toBe("moved true/true");
    expect(result.steps).toBe(4);
    expect(result.toasts).toEqual([{ text: "start", kind: "info" }]);
    expect(toasts).toEqual([{ text: "start", kind: "info" }]);
    expect(adapter.calls.map((call) => call.name)).toEqual(["nav_goto", "nav_goto"]);
    expect(adapter.calls[0]!.params).toEqual({ x: 1, y: 2 });
  });

  test("the guard preempts a coroutine before the syscall leaves the host", async () => {
    const { sandbox, view } = sandboxFor(true);
    const adapter = new RecordingAdapter();
    let guardRuns = 0;
    const stepper = new SkillStepper({
      adapter,
      sandbox,
      guardCheck: () => {
        guardRuns += 1;
        return sandbox.runReflex("guard", view, {}, {});
      },
    });

    const result = await stepper.execute("walk_twice", {});

    expect(result.status).toBe("interrupted");
    expect(result.guardAction?.name).toBe("nav_head");
    expect(result.steps).toBe(2);
    expect(adapter.calls).toEqual([]);
    expect(guardRuns).toBe(1);
  });

  test("an abort signal stops the coroutine between steps", async () => {
    const { sandbox, view } = sandboxFor(false);
    const adapter = new RecordingAdapter();
    const controller = new AbortController();
    controller.abort();
    const stepper = new SkillStepper({
      adapter,
      sandbox,
      guardCheck: () => sandbox.runReflex("guard", view, {}, {}),
      signal: controller.signal,
    });

    const result = await stepper.execute("walk_twice", {});

    expect(result.status).toBe("aborted");
    expect(adapter.calls).toEqual([]);
  });
});
