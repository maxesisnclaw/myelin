import { describe, expect, test } from "bun:test";
import { Brain, buildSystemPrompt, estimateTokens, parseUsageDelta, type ChatMessage } from "../src/core/brain";
import type { EnvironmentAdapter, RawSnapshot, SyscallResult } from "../src/core/adapter";
import type { MindRepo } from "../src/core/mind-repo";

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
  } as unknown as MindRepo;
}

function deps(adapter = new StubAdapter()) {
  return {
    adapter,
    mind: stubMind(),
    latestRaw: (): RawSnapshot => ({ t: 1, seq: 1, data: { state: { temperature: 31 } } }),
    runSkill: async (): Promise<unknown> => ({ ok: true }),
  };
}

interface Recorded {
  messages: ChatMessage[];
  model: string;
  stream: boolean;
  tools: string[];
  authorization: string | null;
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
}

function sseResponse(chunks: unknown[]): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function recording(responses: Array<() => Response>): { seen: Recorded[]; fetch: (input: string, init?: RequestInit) => Promise<Response> } {
  const seen: Recorded[] = [];
  return {
    seen,
    fetch: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages: ChatMessage[];
        model: string;
        stream: boolean;
        tools: Array<{ function: { name: string } }>;
      };
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seen.push({
        messages: body.messages,
        model: body.model,
        stream: body.stream,
        tools: body.tools.map((tool) => tool.function.name),
        authorization: hdrs.authorization ?? hdrs.Authorization ?? null,
      });
      const next = responses[Math.min(seen.length - 1, responses.length - 1)];
      return next ? next() : jsonResponse({ choices: [{ message: { content: "收到。" } }] });
    },
  };
}

function brain(fetchImpl: (input: string, init?: RequestInit) => Promise<Response>, extra: Record<string, unknown> = {}): Brain {
  return new Brain({
    llm: { baseUrl: "http://mock.local/v1/", model: "mock-model", apiKey: "test-key" },
    manual: new StubAdapter().manual,
    tools: deps(),
    fetchImpl,
    ...extra,
  });
}

describe("Brain", () => {
  test("the system prompt is the world's manual plus the soft-layer contract, with no tactics", () => {
    const prompt = buildSystemPrompt("《桩世界原语手册》：温度在 state.temperature。");
    expect(prompt).toContain("《桩世界原语手册》");
    expect(prompt).toContain("perception/view.js");
    expect(prompt).toContain("reflex/guard.js");
    expect(prompt).toContain("skills/*.js");
    expect(prompt).toContain("inspect_raw");
    expect(prompt).toContain("propose_module");
    expect(prompt).toContain("没有行数或字节上限");
    expect(prompt).toContain("大白话中文");
    // nothing about any particular world's tactics
    expect(prompt).not.toContain("僵尸");
    expect(prompt).not.toContain("先拿");
  });

  test("one turn runs several tools in a row and feeds every result back", async () => {
    const mock = recording([
      () =>
        jsonResponse({
          choices: [{
            message: {
              content: null,
              tool_calls: [
                { id: "c1", type: "function", function: { name: "inspect_raw", arguments: '{"path":"state.temperature"}' } },
                { id: "c2", type: "function", function: { name: "set_focus", arguments: '{"title":"把房间温度降到 24 度","note":"现在 31 度","reply":"马上就好"}' } },
              ],
            },
          }],
          usage: { prompt_tokens: 500, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 320 } },
        }),
      () =>
        sseResponse([
          { choices: [{ delta: { content: "先看温" } }] },
          { choices: [{ delta: { content: "度，再动手。" } }] },
          { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 600, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 480 } } },
        ]),
    ]);
    const engine = brain(mock.fetch);
    const replies: string[] = [];
    engine.subscribe((event) => {
      if (event.type === "reply") replies.push(event.text);
    });

    const result = await engine.runOnce({ trigger: "定时思考", situation: "室内 31 度" });

    expect(result.content).toBe("先看温度，再动手。");
    expect(result.toolCalls).toBe(2);
    expect(result.rounds).toBe(1);
    expect(mock.seen).toHaveLength(2);
    expect(mock.seen[0]?.authorization).toBe("Bearer test-key");
    expect(mock.seen[0]?.tools).toEqual([
      "inspect_raw",
      "read_mind",
      "spawn_mind_task",
      "mind_task_status",
      "revert_module",
      "read_note",
      "write_note",
      "run_skill",
      "call_syscall",
      "set_focus",
    ]);
    expect(mock.seen[1]?.messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id)).toEqual(["c1", "c2"]);
    const inspected = mock.seen[1]?.messages.find((message) => message.tool_call_id === "c1");
    expect(inspected?.content).toContain("31");
    expect(engine.focus?.title).toBe("把房间温度降到 24 度");
    expect(replies).toEqual(["马上就好"]);
    expect(engine.tokens.cacheRead).toBe(800);
    expect(engine.tokens.input).toBe(300);
    expect(engine.tokens.calls).toBe(2);
  });

  test("a pre-aborted signal never reaches the network", async () => {
    const mock = recording([() => jsonResponse({ choices: [{ message: { content: "不该发生" } }] })]);
    const engine = brain(mock.fetch);
    const controller = new AbortController();
    controller.abort();

    const result = await engine.runOnce({ trigger: "定时思考", situation: "" }, controller.signal);

    expect(result.aborted).toBe(true);
    expect(mock.seen).toHaveLength(0);
  });

  test("a turn that keeps calling tools stops at the soft ceiling instead of looping forever", async () => {
    let calls = 0;
    const mock = recording([
      () => {
        calls += 1;
        return jsonResponse({
          choices: [{
            message: {
              content: null,
              tool_calls: [{ id: `c${calls}`, type: "function", function: { name: "read_mind", arguments: "{}" } }],
            },
          }],
        });
      },
    ]);
    const engine = brain(mock.fetch, { maxToolRounds: 3 });

    const result = await engine.runOnce({ trigger: "定时思考", situation: "" });

    expect(result.rounds).toBe(3);
    expect(result.toolCalls).toBe(3);
    expect(mock.seen).toHaveLength(3);
  });

  test("above the soft ceiling the oldest messages fold into one summary line", async () => {
    const mock = recording([() => jsonResponse({ choices: [{ message: { content: "看过了，温度还行，先不动。" } }], usage: { prompt_tokens: 10, completion_tokens: 4 } })]);
    const engine = brain(mock.fetch, { compactThresholdTokens: 20, keepMessages: 2 });

    await engine.runOnce({ trigger: "第一次思考", situation: "31 度" });
    await engine.runOnce({ trigger: "第二次思考", situation: "30 度" });
    await engine.runOnce({ trigger: "第三次思考", situation: "29 度" });

    const messages = engine.messages;
    expect(messages.length).toBeLessThanOrEqual(6);
    const summary = messages.find((message) => message.role === "user" && (message.content ?? "").startsWith("[更早的对话已压缩"));
    expect(summary).toBeDefined();
    expect(summary?.content).toContain("第一次思考");
    // the system prompt is never folded away
    expect(messages[0]?.role).toBe("system");
    expect(estimateTokens(messages)).toBeGreaterThan(0);
  });

  test("a non-streaming JSON answer is read the same way", async () => {
    const mock = recording([
      () => jsonResponse({ choices: [{ message: { content: "一切正常。" } }], usage: { prompt_tokens: 20, completion_tokens: 5 } }),
    ]);
    const engine = brain(mock.fetch);

    const result = await engine.runOnce({ trigger: "定时思考", situation: "" });

    expect(result.content).toBe("一切正常。");
    expect(engine.tokens.input).toBe(20);
    expect(engine.tokens.output).toBe(5);
  });

  test("a failing endpoint is reported with its status, not swallowed", async () => {
    const engine = brain(async () => new Response("nope", { status: 503 }));
    await expect(engine.runOnce({ trigger: "定时思考", situation: "" })).rejects.toThrow(/HTTP 503/);
  });

  test("parseUsageDelta separates cached from uncached input across OpenAI, DeepSeek and Anthropic shapes", () => {
    expect(
      parseUsageDelta({
        prompt_tokens: 80_508,
        completion_tokens: 174,
        prompt_tokens_details: { cached_tokens: 80_128 },
      }),
    ).toEqual({ input: 380, output: 174, cacheRead: 80_128, cacheWrite: 0 });

    expect(
      parseUsageDelta({
        prompt_tokens: 10_000,
        completion_tokens: 200,
        prompt_cache_hit_tokens: 8_500,
        prompt_cache_miss_tokens: 1_500,
        prompt_tokens_details: { cached_tokens: 8_500 },
      }),
    ).toEqual({ input: 1_500, output: 200, cacheRead: 8_500, cacheWrite: 0 });

    expect(
      parseUsageDelta({
        input_tokens: 1_200,
        output_tokens: 300,
        cache_read_input_tokens: 9_000,
        cache_creation_input_tokens: 500,
      }),
    ).toEqual({ input: 1_200, output: 300, cacheRead: 9_000, cacheWrite: 500 });
  });
});
