import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { EnvironmentAdapter, RawSnapshot, SyscallResult } from "../src/core/adapter";
import { Brain } from "../src/core/brain";
import {
  ContextHandoverRunner,
  ContextHandoverTracker,
  stripStaleInspectRaw,
  type HandoverPlan,
} from "../src/core/context-handover";
import { LifeNote } from "../src/core/life-note";
import type { MindRepo } from "../src/core/mind-repo";
import { buildModel, type BrainFetch, type ChatMessage } from "../src/core/pi-runtime";
import { RuntimeLoop } from "../src/core/runtime-loop";

const MODEL = buildModel({ baseUrl: "http://mock.local/v1", model: "mock-model" });

class StubAdapter implements EnvironmentAdapter {
  readonly name = "stub";
  readonly manual = "《桩世界原语手册》：state.temperature 是温度，原子操作是 cool。";
  readonly syscalls = [{ name: "cool", description: "cool the room", paramsSchema: { type: "object" } }];
  async raw(): Promise<RawSnapshot> {
    return { t: 1, seq: 1, data: { state: { temperature: 31 } } };
  }
  async invoke(): Promise<SyscallResult> {
    return { ok: true, data: { temperature: 24 } };
  }
}

function stubMind(): MindRepo {
  return {
    listFiles: () => ["perception/view.js", "reflex/guard.js"],
    inspectPath: (path: string) => ({ path, code: "export function project(raw) { return {}; }", manifest: null }),
    proposeChange: () => ({ sha: "0".repeat(40), shortSha: "0000000", message: "", files: [], kind: "update" }),
    revertFile: () => ({ sha: "0".repeat(40), shortSha: "0000000", message: "", files: [], kind: "revert" }),
    recentCommits: () => [],
    onCommit: () => undefined,
  } as unknown as MindRepo;
}

function deps(adapter: EnvironmentAdapter) {
  return {
    adapter,
    mind: stubMind(),
    latestRaw: (): RawSnapshot => ({ t: 1, seq: 1, data: { state: { temperature: 31 } } }),
    runSkill: async (): Promise<unknown> => ({ ok: true }),
  };
}

interface ForegroundTurn {
  content: string;
  promptTokens: number;
  cached?: number;
}

function foreground(turns: ForegroundTurn[]): { fetch: BrainFetch; seen: ChatMessage[][] } {
  const seen: ChatMessage[][] = [];
  let index = 0;
  const fetchImpl: BrainFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { messages: ChatMessage[] };
    seen.push(body.messages);
    const turn = turns[Math.min(index, turns.length - 1)] ?? { content: "收到。", promptTokens: 10 };
    index += 1;
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: turn.content } }],
        usage: { prompt_tokens: turn.promptTokens, completion_tokens: 5, prompt_tokens_details: { cached_tokens: turn.cached ?? 0 } },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return { seen, fetch: fetchImpl };
}

/** A handover model that answers every request with one `submit_handover_note` call. */
function handoverStream(note: string, calls?: { count: number }): StreamFn {
  return (model) => {
    if (calls !== undefined) calls.count += 1;
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "pending",
      timestamp: Date.now(),
    };
    stream.push({ type: "start", partial: message });
    const call = { type: "toolCall" as const, id: "h1", name: "submit_handover_note", arguments: { content: note } };
    message.content = [call];
    stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
    stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message });
    message.stopReason = "toolUse";
    stream.push({ type: "done", reason: "toolUse", message });
    return stream;
  };
}

// ---------------------------------------------------------------------------------------------------------------

describe("the living note", () => {
  test("reads back from disk after a restart and keeps a monotonic revision", () => {
    const dir = mkdtempSync(join(tmpdir(), "myelin-note-"));
    try {
      const file = join(dir, "life-note.md");
      const note = new LifeNote({ file });
      expect(note.revision).toBe(0);
      const written = note.write("# 本世目标\n- 先去消防局拿斧头");
      expect(written.revision).toBe(1);
      expect(readFileSync(file, "utf8")).toBe("# 本世目标\n- 先去消防局拿斧头");

      const reloaded = new LifeNote({ file });
      expect(reloaded.read()).toEqual({ revision: 1, content: "# 本世目标\n- 先去消防局拿斧头" });

      reloaded.write("# 改道\n- 消防局太远，先去五金店");
      expect(reloaded.revision).toBe(2);
      expect(new LifeNote({ file }).read().content).toContain("先去五金店");

      const cleared = reloaded.clear();
      expect(cleared.content).toBe("");
      expect(cleared.revision).toBe(3);
      expect(readFileSync(file, "utf8")).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an in-memory note (file: null) writes nothing and a missing file is simply empty", () => {
    const memory = new LifeNote({ file: null });
    memory.write("只是这一进程里的笔记");
    expect(memory.read().content).toBe("只是这一进程里的笔记");
    expect(memory.revision).toBe(1);

    const missing = join(tmpdir(), "definitely-not-here", "life-note.md");
    expect(existsSync(missing)).toBe(false);
    expect(new LifeNote({ file: missing }).read()).toEqual({ revision: 0, content: "" });
  });
});

describe("the note is a first-segment anchor, not a per-turn injection", () => {
  test("three turns carry the note once in the stable prefix and never inside [现场]", async () => {
    const adapter = new StubAdapter();
    const note = new LifeNote({ file: null });
    note.write("## 唯一标记\n- 灯塔代号 ZEBRA-9，坐标 (120, 340)");
    const llm = foreground([
      { content: "第一次回应", promptTokens: 30 },
      { content: "第二次回应", promptTokens: 32 },
      { content: "第三次回应", promptTokens: 34 },
    ]);
    const brain = new Brain({
      llm: { baseUrl: "http://mock.local/v1", model: "mock-model" },
      manual: adapter.manual,
      tools: deps(adapter),
      lifeNote: note,
      fetchImpl: llm.fetch,
    });

    await brain.runOnce({ trigger: "第一次思考", situation: "室内 31 度" });
    await brain.runOnce({ trigger: "第二次思考", situation: "室内 30 度" });
    await brain.runOnce({ trigger: "第三次思考", situation: "室内 29 度" });

    expect(llm.seen).toHaveLength(3);
    for (const request of llm.seen) {
      const system = request[0];
      expect(system?.role).toBe("system");
      expect(system?.content).toContain("ZEBRA-9");
      // the note appears exactly once in the whole request: inside the mounted prefix
      const occurrences = request.filter((message) => (message.content ?? "").includes("ZEBRA-9"));
      expect(occurrences).toHaveLength(1);
      for (const message of request) {
        if (message.role !== "user") continue;
        expect(message.content ?? "").not.toContain("ZEBRA-9");
      }
    }
    // the agent's own tools read and rewrite the page
    const history = brain.messages;
    expect(history[0]?.content).toContain("本世活笔记");
  });

  test("read_note and write_note are on the foreground surface and move the revision", async () => {
    const adapter = new StubAdapter();
    const note = new LifeNote({ file: null });
    let step = 0;
    const seen: ChatMessage[][] = [];
    const fetchImpl: BrainFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages: ChatMessage[]; tools: Array<{ function: { name: string } }> };
      seen.push(body.messages);
      step += 1;
      if (step === 1) {
        return new Response(
          JSON.stringify({
            choices: [{
              message: {
                content: null,
                tool_calls: [
                  { id: "n1", type: "function", function: { name: "write_note", arguments: JSON.stringify({ content: "# 新版\n- 去医院" }) } },
                  { id: "n2", type: "function", function: { name: "read_note", arguments: "{}" } },
                ],
              },
            }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "笔记改好了。" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const brain = new Brain({
      llm: { baseUrl: "http://mock.local/v1", model: "mock-model" },
      manual: adapter.manual,
      tools: deps(adapter),
      lifeNote: note,
      fetchImpl,
    });

    const result = await brain.runOnce({ trigger: "记一下", situation: "室内" });
    expect(result.content).toBe("笔记改好了。");
    expect(note.read()).toEqual({ revision: 1, content: "# 新版\n- 去医院" });
    const toolResults = (seen[1] ?? []).filter((message) => message.role === "tool");
    expect(toolResults).toHaveLength(2);
    expect(toolResults[0]?.content).toContain('"revision":1');
    expect(toolResults[1]?.content).toContain("去医院");
  });
});

describe("the double gate", () => {
  const tracker = (): ContextHandoverTracker =>
    new ContextHandoverTracker({ contextWindow: 100, softContextRatio: 0.2, hardContextRatio: 0.9, ttftThresholdMs: 1_000, minTtftSamples: 3, sampleSize: 5, cooldownRounds: 3 });

  test("tokens over the soft ratio but a fast TTFT does not trigger", () => {
    const gate = tracker();
    for (let index = 0; index < 5; index += 1) gate.recordCall({ promptTokens: 30, ttftMs: 200 });
    expect(gate.lastPromptTokens).toBe(30);
    expect(gate.rollingMedianTtftMs).toBe(200);
    expect(gate.gate()).toBeNull();
  });

  test("a slow TTFT but a small prompt does not trigger", () => {
    const gate = tracker();
    for (let index = 0; index < 5; index += 1) gate.recordCall({ promptTokens: 5, ttftMs: 9_000 });
    expect(gate.rollingMedianTtftMs).toBe(9_000);
    expect(gate.gate()).toBeNull();
  });

  test("fewer than three TTFT samples never open the soft gate", () => {
    const gate = tracker();
    gate.recordCall({ promptTokens: 60, ttftMs: 5_000 });
    gate.recordCall({ promptTokens: 60, ttftMs: 5_000 });
    expect(gate.gate()).toBeNull();
    gate.recordCall({ promptTokens: 60, ttftMs: 5_000 });
    expect(gate.gate()).toBe("soft-ttft");
  });

  test("both gates together open it, and one handover at a time with a quiet period after", () => {
    const gate = tracker();
    for (let index = 0; index < 5; index += 1) gate.recordCall({ promptTokens: 30, ttftMs: 3_000 });
    expect(gate.gate()).toBe("soft-ttft");
    expect(gate.begin()).toBe(true);
    expect(gate.gate()).toBeNull(); // single flight
    expect(gate.begin()).toBe(false);
    gate.noteRound();
    gate.noteRound();
    gate.noteRound();
    gate.complete();
    expect(gate.metrics().handoverCount).toBe(1);
    // the fresh context gets three quiet rounds
    expect(gate.gate()).toBeNull();
    gate.noteRound();
    expect(gate.gate()).toBeNull();
    gate.noteRound();
    gate.noteRound();
    expect(gate.gate()).toBe("soft-ttft");
  });

  test("the hard ceiling fires whatever the latency says, even before any TTFT history", () => {
    const gate = tracker();
    gate.recordCall({ promptTokens: 95, ttftMs: 1 });
    expect(gate.gate()).toBe("hard-ceiling");
  });

  test("the rolling median keeps the newest five samples", () => {
    const gate = tracker();
    for (const ttftMs of [100, 900, 5_000, 5_200, 5_400]) gate.recordCall({ promptTokens: 10, ttftMs });
    expect(gate.rollingMedianTtftMs).toBe(5_000);
    gate.recordCall({ promptTokens: 10, ttftMs: 120 });
    // the oldest sample (100) is gone: [120, 900, 5000, 5200, 5400]
    expect(gate.rollingMedianTtftMs).toBe(5_000);
  });
});

describe("the background handover", () => {
  function runnerWith(note: LifeNote, draft: string, calls?: { count: number }): ContextHandoverRunner {
    return new ContextHandoverRunner({
      contextWindow: 100,
      lifeNote: note,
      model: MODEL,
      streamFn: handoverStream(draft, calls),
      softContextRatio: 0.2,
      hardContextRatio: 0.9,
      ttftThresholdMs: 1_000,
      minTtftSamples: 3,
    });
  }

  const baseMessages: ChatMessage[] = [
    { role: "system", content: "SYSTEM" },
    { role: "user", content: "[现场] 第一轮" },
    { role: "assistant", content: "第一轮回复" },
  ];

  function openGate(runner: ContextHandoverRunner): void {
    for (let index = 0; index < 3; index += 1) runner.recordCall({ promptTokens: 30, ttftMs: 3_000 });
  }

  test("messages the foreground produced while the pass ran are all kept", async () => {
    const note = new LifeNote({ file: null });
    note.write("# 旧笔记\n- 去消防局");
    const calls = { count: 0 };
    const runner = runnerWith(note, "# 新笔记\n- 消防局在东边 120 格", calls);
    openGate(runner);
    expect(runner.maybeStart(baseMessages)).toBe(true);
    expect(runner.metrics().handoverInFlight).toBe(true);
    await runner.whenSettled();
    expect(calls.count).toBe(1);

    const later: ChatMessage[] = [
      ...baseMessages,
      { role: "user", content: "[现场] 第二轮" },
      { role: "assistant", content: "第二轮回复" },
      { role: "user", content: "[现场] 第三轮" },
      { role: "assistant", content: "第三轮回复" },
    ];
    const applied = runner.applyReady(later);
    expect(applied).not.toBeNull();
    expect(applied?.discarded).toBe(false);
    expect(applied?.note.content).toContain("消防局在东边 120 格");
    expect(applied?.note.revision).toBe(2);
    expect(applied?.body.map((message) => message.content)).toEqual(["[现场] 第二轮", "第二轮回复", "[现场] 第三轮", "第三轮回复"]);
    expect(runner.metrics().handoverCount).toBe(1);
    expect(runner.metrics().handoverInFlight).toBe(false);
  });

  test("a note the foreground rewrote during the pass is never overwritten by the stale draft", async () => {
    const note = new LifeNote({ file: null });
    note.write("# 旧笔记\n- 去消防局");
    const runner = runnerWith(note, "# 后台稿\n- 这个版本已经过时");
    openGate(runner);
    expect(runner.maybeStart(baseMessages)).toBe(true);
    await runner.whenSettled();

    // the foreground wrote its own newer page while the background was thinking
    note.write("# 前台自己写的\n- 五金店更近");
    const applied = runner.applyReady([...baseMessages, { role: "user", content: "[现场] 第二轮" }, { role: "assistant", content: "第二轮回复" }]);
    expect(applied?.discarded).toBe(true);
    expect(applied?.body).toEqual([]);
    expect(note.read().content).toBe("# 前台自己写的\n- 五金店更近");
    expect(note.read().content).not.toContain("这个版本已经过时");
    expect(runner.metrics().handoverCount).toBe(0);
    expect(runner.metrics().handoverInFlight).toBe(false);
  });

  test("thick increments with only fresh inspect_raw results kept; older bulky ones become placeholders", () => {
    const note = new LifeNote({ file: null });
    note.write("# 旧");
    const stale = JSON.stringify({ ok: true, data: "X".repeat(2_000) });
    const fresh = JSON.stringify({ ok: true, data: "Y".repeat(2_000) });
    const messages: ChatMessage[] = [
      { role: "system", content: "SYSTEM" },
      { role: "user", content: "第一轮" },
      { role: "assistant", content: null, tool_calls: [{ id: "old", type: "function", function: { name: "inspect_raw", arguments: '{"path":"old"}' } }] },
      { role: "tool", tool_call_id: "old", content: stale },
      { role: "user", content: "第二轮" },
      { role: "assistant", content: "第二轮回复" },
      { role: "user", content: "第三轮" },
      { role: "assistant", content: null, tool_calls: [{ id: "new", type: "function", function: { name: "inspect_raw", arguments: '{"path":"new"}' } }] },
      { role: "tool", tool_call_id: "new", content: fresh },
    ];
    const stripped = stripStaleInspectRaw(messages, 2);
    expect(stripped[3]?.content).toContain("已在下一次上下文换代时剥离");
    expect(stripped[3]?.content).not.toContain("X".repeat(100));
    expect(stripped[8]?.content).toBe(fresh);
  });

  test("the applied context rebuilds from the plan: system, note, increments with stale inspect_raw stripped", async () => {
    const note = new LifeNote({ file: null });
    note.write("# 旧");
    const runner = runnerWith(note, "# 新\n- 据点：教堂");
    openGate(runner);
    expect(runner.maybeStart(baseMessages)).toBe(true);
    await runner.whenSettled();
    const increment: ChatMessage[] = [
      { role: "user", content: "第二轮" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "inspect_raw", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: JSON.stringify({ ok: true, data: "Z".repeat(2_000) }) },
      { role: "user", content: "第三轮" },
      { role: "assistant", content: "第三轮回复" },
      { role: "user", content: "第四轮" },
      { role: "assistant", content: "第四轮回复" },
    ];
    const applied = runner.applyReady([...baseMessages, ...increment]);
    expect(applied?.discarded).toBe(false);
    const body = applied?.body ?? [];
    expect(body[0]?.content).toBe("第二轮");
    expect(body[2]?.content).toContain("已在下一次上下文换代时剥离");
    expect(body.at(-1)?.content).toBe("第四轮回复");
  });

  test("a failing handover call releases the flight without counting a switch", async () => {
    const note = new LifeNote({ file: null });
    note.write("# 旧");
    const runner = new ContextHandoverRunner({
      contextWindow: 100,
      lifeNote: note,
      model: MODEL,
      streamFn: () => {
        throw new Error("the handover model is down");
      },
      ttftThresholdMs: 1_000,
      minTtftSamples: 3,
    });
    openGate(runner);
    expect(runner.maybeStart(baseMessages)).toBe(true);
    await runner.whenSettled();
    expect(runner.takePending()).toBeNull();
    expect(runner.metrics().handoverCount).toBe(0);
    expect(runner.metrics().handoverInFlight).toBe(false);
  });
});

describe("the handover inside Brain", () => {
  test("a triggered handover swaps the context at the next idle boundary and exposes real metrics", async () => {
    const adapter = new StubAdapter();
    const note = new LifeNote({ file: null });
    note.write("# 旧笔记\n- 先去消防局");
    const llm = foreground([
      { content: "第一轮回复", promptTokens: 50 },
      { content: "第二轮回复", promptTokens: 55 },
      { content: "第三轮回复", promptTokens: 60 },
      { content: "第四轮回复", promptTokens: 12 },
    ]);
    const brain = new Brain({
      llm: { baseUrl: "http://mock.local/v1", model: "mock-model" },
      manual: adapter.manual,
      tools: deps(adapter),
      lifeNote: note,
      fetchImpl: llm.fetch,
      handoverStreamFn: handoverStream("# 新版活笔记\n- 消防局在东南 400 格，斧头已拿到"),
      contextWindow: 100,
      handover: { softContextRatio: 0.2, hardContextRatio: 0.9, ttftThresholdMs: 0 },
    });

    await brain.runOnce({ trigger: "第一轮", situation: "室内" });
    await brain.runOnce({ trigger: "第二轮", situation: "室内" });
    await brain.runOnce({ trigger: "第三轮", situation: "室内" });
    await brain.whenHandoverSettled();
    expect(brain.contextMetrics.handoverCount).toBe(0); // the draft is ready but not switched yet

    await brain.runOnce({ trigger: "第四轮", situation: "室内" });

    expect(note.read().content).toContain("消防局在东南 400 格");
    expect(llm.seen[3]?.[0]?.content).toContain("新版活笔记");
    expect(llm.seen[3]?.[0]?.content).not.toContain("先去消防局");
    // the increment from the turn that triggered the pass is not lost
    expect(llm.seen[3]?.some((message) => (message.content ?? "").includes("第三轮"))).toBe(true);
    const metrics = brain.contextMetrics;
    expect(metrics.contextWindow).toBe(100);
    expect(metrics.lastPromptTokens).toBe(12);
    expect(metrics.handoverCount).toBe(1);
    expect(metrics.handoverInFlight).toBe(false);
    expect(metrics.rollingMedianTtftMs).not.toBeNull();
  });

  test("a new generation clears the note and re-mounts an empty anchor", async () => {
    const adapter = new StubAdapter();
    const note = new LifeNote({ file: null });
    note.write("# 上一世\n- 银行里有枪");
    const llm = foreground([
      { content: "先看看。", promptTokens: 20 },
      { content: "重新开始。", promptTokens: 20 },
    ]);
    const brain = new Brain({
      llm: { baseUrl: "http://mock.local/v1", model: "mock-model" },
      manual: adapter.manual,
      tools: deps(adapter),
      lifeNote: note,
      fetchImpl: llm.fetch,
    });
    await brain.runOnce({ trigger: "第一轮", situation: "室内" });
    expect(brain.messages[0]?.content).toContain("银行里有枪");

    brain.resetHistory();
    expect(note.read().content).toBe("");
    expect(brain.messages).toHaveLength(1);
    expect(brain.messages[0]?.content).not.toContain("银行里有枪");

    await brain.runOnce({ trigger: "新一世第一轮", situation: "街上" });
    expect(llm.seen[1]?.[0]?.content).not.toContain("银行里有枪");
  });

  test("/status sees the context metrics through the runtime snapshot", async () => {    const adapter = new StubAdapter();
    const llm = foreground([{ content: "收到。", promptTokens: 40 }]);
    const brain = new Brain({
      llm: { baseUrl: "http://mock.local/v1", model: "mock-model" },
      manual: adapter.manual,
      tools: deps(adapter),
      fetchImpl: llm.fetch,
      contextWindow: 100,
    });
    const runtime = new RuntimeLoop({ adapter, mind: stubMind(), repoDisplay: "test/repo", brainIntervalMs: 0 });
    runtime.attachBrain(brain);
    await brain.runOnce({ trigger: "看一眼", situation: "室内" });

    const state = runtime.getState();
    expect(state.contextMetrics).toBeDefined();
    expect(state.contextMetrics?.contextWindow).toBe(100);
    expect(state.contextMetrics?.lastPromptTokens).toBe(40);
    expect(state.contextMetrics?.handoverInFlight).toBe(false);
  });

  test("the death review carries this life's final note", async () => {
    const adapter = new StubAdapter();
    const note = new LifeNote({ file: null });
    note.write("# 遗言\n- 别去北边，那里有尸群");
    const llm = foreground([{ content: "记住了，下一世绕开北边。", promptTokens: 20 }]);
    const brain = new Brain({
      llm: { baseUrl: "http://mock.local/v1", model: "mock-model" },
      manual: adapter.manual,
      tools: deps(adapter),
      lifeNote: note,
      fetchImpl: llm.fetch,
    });
    const runtime = new RuntimeLoop({ adapter, mind: stubMind(), repoDisplay: "test/repo", brainIntervalMs: 0 });
    runtime.attachBrain(brain);

    await runtime.reviewGeneration({ generation: 3, cause: "测试结束", aliveMs: 60_000, gameDays: 2, zombieKills: 1, telemetry: "t=-1s health=0" });
    const review = llm.seen[0]?.at(-1)?.content ?? "";
    expect(review).toContain("本世最终活笔记");
    expect(review).toContain("别去北边");
  });
});

describe("handover plan bookkeeping", () => {
  test("a plan carries the frozen length, the note revision and the gate that opened it", async () => {
    const note = new LifeNote({ file: null });
    note.write("# 旧");
    const runner = new ContextHandoverRunner({
      contextWindow: 100,
      lifeNote: note,
      model: MODEL,
      streamFn: handoverStream("# 新"),
      ttftThresholdMs: 1_000,
      minTtftSamples: 3,
    });
    const messages: ChatMessage[] = [
      { role: "system", content: "SYSTEM" },
      { role: "user", content: "第一轮" },
      { role: "assistant", content: "第一轮回复" },
    ];
    for (let index = 0; index < 3; index += 1) runner.recordCall({ promptTokens: 30, ttftMs: 3_000 });
    runner.maybeStart(messages);
    await runner.whenSettled();
    const plan: HandoverPlan | null = runner.takePending();
    expect(plan).not.toBeNull();
    expect(plan?.snapshotLen).toBe(3);
    expect(plan?.snapshotNoteRevision).toBe(1);
    expect(plan?.reason).toBe("soft-ttft");
    expect(plan?.content).toBe("# 新");
  });
});
