/**
 * The one place where Myelin talks to a model.
 *
 * The loop, the tool calls, the abort path and the transcript state come from
 * `@earendil-works/pi-agent-core`; the wire protocol (transcript messages, streaming events, usage,
 * stop reasons) comes from `@earendil-works/pi-ai`. This module is the adapter in between: it turns
 * an OpenAI-compatible `/chat/completions` endpoint into a pi-ai `StreamFn`, and converts between the
 * engine's own flat message shape (`ChatMessage`) and pi's transcript messages (`Message`).
 *
 * Nothing here knows what a game is, and no coding compaction is involved: the context is whatever
 * the caller hands over.
 */
import {
  contentText,
  createAssistantMessageEventStream,
  createInitialSystemMessage,
  getCurrentSystemPrompt,
  getCurrentTools,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type JsonObject,
  type Message,
  type Model,
  type Tool,
  type ToolCall as PiToolCall,
  type ToolResultMessage,
  type Usage,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";

export type BrainFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface LlmConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  temperature?: number;
  maxTokens?: number;
  headers?: Record<string, string>;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  calls: number;
}

export interface ParsedUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** The model's real window, never a shrunk convenience value. */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 384_000;

export interface ModelLimits {
  contextWindow?: number;
  maxOutputTokens?: number;
}

/** The pi-ai model descriptor for an OpenAI-compatible endpoint: the engine's own limits, faithfully. */
export function buildModel(config: LlmConfig, limits: ModelLimits = {}): Model<"openai-completions"> {
  return {
    id: config.model,
    name: config.model,
    api: "openai-completions",
    provider: "myelin",
    baseUrl: config.baseUrl,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: limits.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: limits.maxOutputTokens ?? config.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
  };
}

export function emptyUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function numberAt(source: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return 0;
}

/**
 * Normalize one provider usage block into disjoint buckets (`input` = uncached input, `cacheRead` = cached input).
 * OpenAI/DeepSeek `prompt_tokens` includes cached tokens; Anthropic `input_tokens` already excludes them. Cached
 * input is never billed twice.
 */
export function parseUsageDelta(raw: Record<string, unknown> | null): ParsedUsage | null {
  if (raw === null) return null;
  const details = asRecord(raw.prompt_tokens_details) ?? {};
  const output = Math.max(0, numberAt(raw, "completion_tokens", "output_tokens"));
  const cacheRead = Math.max(
    0,
    numberAt(details, "cached_tokens") || numberAt(raw, "cache_read_input_tokens", "prompt_cache_hit_tokens"),
  );
  const cacheWrite = Math.max(0, numberAt(raw, "cache_creation_input_tokens"));

  let input: number;
  if (typeof raw.prompt_tokens === "number" && Number.isFinite(raw.prompt_tokens)) {
    const promptTotal = Math.max(0, raw.prompt_tokens);
    const explicitMiss = raw.prompt_cache_miss_tokens;
    input =
      typeof explicitMiss === "number" && Number.isFinite(explicitMiss) && explicitMiss >= 0 && explicitMiss <= promptTotal
        ? explicitMiss
        : Math.max(0, promptTotal - cacheRead);
  } else {
    input = Math.max(0, numberAt(raw, "input_tokens"));
  }

  if (input + output + cacheRead + cacheWrite <= 0) return null;
  return { input, output, cacheRead, cacheWrite };
}

/** Rough token estimate: CJK is about one token per character, Latin about one per four. */
export function estimateTokens(messages: readonly ChatMessage[]): number {
  let total = 0;
  for (const message of messages) {
    const text = message.content ?? "";
    const cjk = (text.match(/[\u3400-\u9fff]/g) ?? []).length;
    total += cjk + Math.ceil((text.length - cjk) / 4);
    for (const call of message.tool_calls ?? []) total += Math.ceil(call.function.arguments.length / 4);
  }
  return total;
}

// ---------------------------------------------------------------------------------------------------------------
// transcript conversion
// ---------------------------------------------------------------------------------------------------------------

function toJsonObject(text: string): JsonObject {
  if (text.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(text);
    const record = asRecord(parsed);
    if (record !== null) return record as JsonObject;
  } catch {
    // a broken argument string still has to reach the model as a call: it becomes an empty object
  }
  return {};
}

/** The engine's flat history as pi transcript messages, with the tool declarations on the leading system message. */
export function toPiMessages(messages: readonly ChatMessage[], tools: readonly Tool[] = []): Message[] {
  const out: Message[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      const initial = out.length === 0 && tools.length > 0 ? createInitialSystemMessage(message.content ?? "", [...tools]) : undefined;
      out.push(initial ?? { role: "system", content: message.content ?? "", timestamp: Date.now() });
      continue;
    }
    if (message.role === "user") {
      out.push({ role: "user", content: message.content ?? "", timestamp: Date.now() });
      continue;
    }
    if (message.role === "assistant") {
      const content: AssistantMessage["content"] = [];
      const text = message.content ?? "";
      if (text.length > 0) content.push({ type: "text", text });
      for (const call of message.tool_calls ?? []) {
        content.push({
          type: "toolCall",
          id: call.id,
          name: call.function.name,
          arguments: toJsonObject(call.function.arguments),
        });
      }
      out.push({
        role: "assistant",
        content,
        api: "openai-completions",
        provider: "myelin",
        model: "",
        usage: piUsage(null),
        stopReason: (message.tool_calls ?? []).length > 0 ? "toolUse" : "stop",
        timestamp: Date.now(),
      });
      continue;
    }
    const result: ToolResultMessage = {
      role: "toolResult",
      toolCallId: message.tool_call_id ?? "",
      toolName: message.name ?? "",
      content: [{ type: "text", text: message.content ?? "" }],
      isError: false,
      timestamp: Date.now(),
    };
    out.push(result);
  }
  return out;
}

/** pi transcript messages back into the engine's flat history (what `/status`, the HUD and tests read). */
export function toChatMessages(messages: readonly Message[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      out.push({ role: "system", content: typeof message.content === "string" ? message.content : contentText(message.content) });
      continue;
    }
    if (message.role === "user") {
      out.push({ role: "user", content: typeof message.content === "string" ? message.content : contentText(message.content) });
      continue;
    }
    if (message.role === "assistant") {
      const text = contentText(message.content);
      const calls: ToolCall[] = [];
      for (const block of message.content) {
        if (block.type !== "toolCall") continue;
        calls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.arguments) } });
      }
      out.push({
        role: "assistant",
        content: text.length > 0 ? text : null,
        ...(calls.length > 0 ? { tool_calls: calls } : {}),
      });
      continue;
    }
    out.push({
      role: "tool",
      tool_call_id: message.toolCallId,
      name: message.toolName,
      content: contentText(message.content),
    });
  }
  return out;
}

/** The leading system prompt of a pi transcript, after every later system delta is replayed. */
export function systemPromptOf(messages: readonly Message[]): string {
  return getCurrentSystemPrompt(messages);
}

/** The tool declarations a pi transcript currently carries. */
export function toolsOf(messages: readonly Message[]): Tool[] {
  return getCurrentTools(messages);
}

function piUsage(usage: ParsedUsage | null): Usage {
  const input = usage?.input ?? 0;
  const output = usage?.output ?? 0;
  const cacheRead = usage?.cacheRead ?? 0;
  const cacheWrite = usage?.cacheWrite ?? 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** One assistant message's usage, already in disjoint buckets. */
export function usageOf(message: AssistantMessage): ParsedUsage {
  return {
    input: message.usage.input,
    output: message.usage.output,
    cacheRead: message.usage.cacheRead,
    cacheWrite: message.usage.cacheWrite,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// the OpenAI-compatible stream function
// ---------------------------------------------------------------------------------------------------------------

/** What one real request cost, measured (or, when the provider reports nothing, estimated). */
export interface LlmCallMetrics {
  /** Total input tokens: uncached input plus cache reads. */
  promptTokens: number;
  /** Milliseconds from sending the request to the first streamed chunk. */
  ttftMs: number;
  /** Milliseconds for the whole response. */
  durationMs: number;
  /** False when the provider sent no usage block and `promptTokens` is an estimate. */
  usageReported: boolean;
}

export interface OpenAIStreamOptions {
  fetchImpl?: BrainFetch;
  apiKey?: string;
  headers?: Record<string, string>;
  temperature?: number;
  /** The model's native output ceiling; sent as `max_tokens` unless a call overrides it. */
  maxOutputTokens?: number;
  /** Retries for a disconnected request or a 5xx/429 status (default 0: fail fast). */
  maxRetries?: number;
  retryBaseMs?: number;
  onUsage?: (delta: ParsedUsage) => void;
  onMetrics?: (metrics: LlmCallMetrics) => void;
  onRetry?: (attempt: number, error: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    return describeError(error);
  }
}

interface StreamChunk {
  choices?: Array<{
    delta?: { content?: string; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> };
    finish_reason?: string | null;
  }>;
  usage?: Record<string, unknown> | null;
}

function newAssistantMessage(model: Model<string>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: piUsage(null),
    stopReason: "pending",
    timestamp: Date.now(),
  };
}

/** Turn one provider finish reason into pi's stop reason. */
function stopReasonOf(reason: string | null | undefined, sawToolCall: boolean): "stop" | "length" | "toolUse" {
  if (reason === "length") return "length";
  if (sawToolCall || reason === "tool_calls" || reason === "tool_use") return "toolUse";
  return "stop";
}

function parseToolArguments(raw: string): { arguments: JsonObject; error?: string } {
  if (raw.trim() === "") return { arguments: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    const record = asRecord(parsed);
    if (record === null) return { arguments: {}, error: "tool arguments must be a JSON object" };
    return { arguments: record as JsonObject };
  } catch (error) {
    return { arguments: {}, error: `tool arguments were not valid JSON: ${describeError(error)}` };
  }
}

interface ReadOutcome {
  finishReason: string | null;
}

/** Read an OpenAI-compatible response: SSE when it streams, a plain JSON body when it does not. */
async function readResponse(
  response: Response,
  onChunk: (chunk: StreamChunk) => void,
  onUsage: (usage: Record<string, unknown>) => void,
): Promise<ReadOutcome> {
  const contentType = response.headers.get("content-type") ?? "";
  if (response.body === null || contentType.includes("application/json")) {
    const payload = asRecord(JSON.parse(await response.text()));
    if (payload === null) return { finishReason: null };
    const choice = Array.isArray(payload.choices) ? asRecord(payload.choices[0]) : null;
    const result: ReadOutcome = { finishReason: typeof choice?.finish_reason === "string" ? choice.finish_reason : null };
    const usage = asRecord(payload.usage);
    if (usage !== null) onUsage(usage);
    const message = choice === null ? null : asRecord(choice.message);
    if (message === null) return result;
    const text = typeof message.content === "string" ? message.content : "";
    const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    onChunk({
      choices: [{
        delta: {
          content: text,
          tool_calls: rawCalls.map((rawCall, index) => {
            const record = asRecord(rawCall) ?? {};
            const fn = asRecord(record.function) ?? {};
            return {
              index,
              id: typeof record.id === "string" ? record.id : `call_${index}`,
              function: {
                name: typeof fn.name === "string" ? fn.name : "",
                arguments: typeof fn.arguments === "string" ? fn.arguments : "",
              },
            };
          }),
        },
        finish_reason: result.finishReason,
      }],
    });
    return result;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finishReason: string | null = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line.startsWith("data:")) continue;
        const payload = line.slice("data:".length).trim();
        if (payload === "[DONE]") return { finishReason };
        if (payload.length === 0) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue;
        }
        const chunk = asRecord(parsed);
        if (chunk === null) continue;
        const usage = asRecord(chunk.usage);
        if (usage !== null) onUsage(usage);
        const choice = Array.isArray(chunk.choices) ? asRecord(chunk.choices[0]) : null;
        if (choice !== null && typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
          finishReason = choice.finish_reason;
        }
        onChunk(chunk as StreamChunk);
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // the stream is already closed
    }
  }
  return { finishReason };
}

/** The OpenAI wire shape of a pi transcript: one system line, then every user/assistant/tool turn in order. */
function openAIMessages(messages: readonly Message[], systemPrompt: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (systemPrompt.length > 0) out.push({ role: "system", content: systemPrompt });
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      out.push({ role: "user", content: typeof message.content === "string" ? message.content : contentText(message.content) });
      continue;
    }
    if (message.role === "assistant") {
      const text = contentText(message.content);
      const calls: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> = [];
      for (const block of message.content) {
        if (block.type !== "toolCall") continue;
        calls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.arguments) } });
      }
      out.push({
        role: "assistant",
        content: text.length > 0 ? text : null,
        ...(calls.length > 0 ? { tool_calls: calls } : {}),
      });
      continue;
    }
    out.push({ role: "tool", tool_call_id: message.toolCallId, content: contentText(message.content) });
  }
  return out;
}

/**
 * The pi-ai stream function for an OpenAI-compatible endpoint.
 *
 * It measures what the requirement asks for on every real call: the time to the first streamed chunk
 * (`ttftMs`) and the true prompt size (`input + cacheRead`, or an estimate when the provider reports
 * no usage block). Failures come back as pi `error` events, never as thrown promises, and an external
 * abort ends the stream as `aborted`.
 */
export function createOpenAIStreamFn(options: OpenAIStreamOptions = {}): StreamFn {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? sleepMs;

  return (model, context, streamOptions): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();
    const startedAt = now();
    const signal = streamOptions?.signal;

    void (async (): Promise<void> => {
      const message = newAssistantMessage(model);
      const requestMessages = openAIMessages(context.messages, systemPromptOf(context.messages));
      const declared = toolsOf(context.messages);
      const url = `${model.baseUrl.replace(/\/+$/, "")}/chat/completions`;
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream",
        ...(options.headers ?? {}),
      };
      const apiKey = streamOptions?.apiKey ?? options.apiKey;
      if (apiKey !== undefined && apiKey.length > 0) headers.authorization = `Bearer ${apiKey}`;

      const body: Record<string, unknown> = {
        model: model.id,
        messages: requestMessages,
        stream: true,
        stream_options: { include_usage: true },
      };
      if (declared.length > 0) {
        body.tools = declared.map((tool) => ({
          type: "function",
          function: { name: tool.name, description: tool.description, parameters: tool.parameters },
        }));
        body.tool_choice = "auto";
      }
      const temperature = streamOptions?.temperature ?? options.temperature;
      if (temperature !== undefined) body.temperature = temperature;
      const maxTokens = streamOptions?.maxTokens ?? options.maxOutputTokens ?? model.maxTokens;
      if (maxTokens !== undefined && maxTokens > 0) body.max_tokens = maxTokens;
      const payload = JSON.stringify(body);

      let firstChunkAt: number | null = null;
      let usageReported = false;
      let emitted = false;
      const calls = new Map<number, { id: string; name: string; arguments: string; contentIndex: number }>();

      const pushChunk = (chunk: StreamChunk): void => {
        const delta = chunk.choices?.[0]?.delta;
        if (delta === undefined) return;
        if (typeof delta.content === "string" && delta.content.length > 0) {
          let index = message.content.findIndex((block) => block.type === "text");
          if (index < 0) {
            message.content.push({ type: "text", text: "" });
            index = message.content.length - 1;
            stream.push({ type: "text_start", contentIndex: index, partial: message });
          }
          const block = message.content[index];
          if (block !== undefined && block.type === "text") block.text += delta.content;
          emitted = true;
          stream.push({ type: "text_delta", contentIndex: index, delta: delta.content, partial: message });
        }
        for (const piece of delta.tool_calls ?? []) {
          const index = typeof piece.index === "number" ? piece.index : 0;
          let call = calls.get(index);
          if (call === undefined) {
            message.content.push({ type: "toolCall", id: "", name: "", arguments: {} });
            call = { id: "", name: "", arguments: "", contentIndex: message.content.length - 1 };
            calls.set(index, call);
            stream.push({ type: "toolcall_start", contentIndex: call.contentIndex, partial: message });
          }
          if (typeof piece.id === "string" && piece.id.length > 0) call.id = piece.id;
          if (typeof piece.function?.name === "string" && piece.function.name.length > 0) call.name += piece.function.name;
          if (typeof piece.function?.arguments === "string") call.arguments += piece.function.arguments;
          emitted = true;
          stream.push({
            type: "toolcall_delta",
            contentIndex: call.contentIndex,
            delta: piece.function?.arguments ?? "",
            partial: message,
          });
        }
      };

      const closeBlocks = (): void => {
        for (let index = 0; index < message.content.length; index += 1) {
          const block = message.content[index];
          if (block === undefined) continue;
          if (block.type === "text") stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: message });
          if (block.type === "toolCall") stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: message });
        }
      };

      const finishError = (text: string, aborted: boolean): void => {
        message.stopReason = aborted ? "aborted" : "error";
        message.errorMessage = text;
        stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: message });
      };

      const reportMetrics = (): void => {
        options.onMetrics?.({
          promptTokens: usageReported
            ? Math.max(0, Math.round(message.usage.input + message.usage.cacheRead))
            : Math.max(0, Math.round(estimateTokens(requestMessages as unknown as ChatMessage[]))),
          ttftMs: Math.max(0, Math.round((firstChunkAt ?? now()) - startedAt)),
          durationMs: Math.max(0, Math.round(now() - startedAt)),
          usageReported,
        });
      };

      stream.push({ type: "start", partial: message });

      const maxRetries = Math.max(0, options.maxRetries ?? 0);
      const retryBase = Math.max(0, options.retryBaseMs ?? 1000);
      for (let attempt = 0; ; attempt += 1) {
        if (signal?.aborted === true) {
          finishError("the request was aborted", true);
          return;
        }
        let response: Response;
        try {
          response = await fetchImpl(url, { method: "POST", headers, body: payload, signal });
        } catch (error) {
          if (signal?.aborted) {
            finishError("the request was aborted", true);
            return;
          }
          const text = `the model endpoint could not be reached: ${describeError(error)}`;
          if (attempt < maxRetries) {
            options.onRetry?.(attempt + 1, text);
            await sleep(retryBase * 2 ** attempt);
            continue;
          }
          finishError(text, false);
          return;
        }

        if (!response.ok) {
          const detail = await safeText(response);
          const text = `the model answered HTTP ${response.status}: ${detail.slice(0, 300)}`;
          if (RETRYABLE_STATUS.has(response.status) && attempt < maxRetries) {
            options.onRetry?.(attempt + 1, text);
            await sleep(retryBase * 2 ** attempt);
            continue;
          }
          finishError(text, false);
          return;
        }

        calls.clear();
        message.content = [];
        let outcome: ReadOutcome;
        try {
          outcome = await readResponse(
            response,
            (chunk) => {
              if (firstChunkAt === null) firstChunkAt = now();
              pushChunk(chunk);
            },
            (usage) => {
              const delta = parseUsageDelta(usage);
              if (delta === null) return;
              usageReported = true;
              options.onUsage?.(delta);
              message.usage = piUsage(delta);
            },
          );
        } catch (error) {
          if (signal?.aborted) {
            finishError("the request was aborted", true);
            return;
          }
          const text = `the model stream broke off: ${describeError(error)}`;
          if (!emitted && attempt < maxRetries) {
            options.onRetry?.(attempt + 1, text);
            await sleep(retryBase * 2 ** attempt);
            continue;
          }
          finishError(text, false);
          return;
        }

        const ordered = [...calls.entries()].sort((left, right) => left[0] - right[0]);
        for (const [position, [, call]] of ordered.entries()) {
          const parsed = parseToolArguments(call.arguments);
          const block: PiToolCall = {
            type: "toolCall",
            id: call.id.length > 0 ? call.id : `call_${position}`,
            name: call.name,
            arguments: parsed.arguments,
            ...(parsed.error === undefined ? {} : { argumentsError: parsed.error }),
          };
          message.content[call.contentIndex] = block;
        }
        const reason = stopReasonOf(outcome.finishReason, ordered.length > 0);
        message.stopReason = reason;
        message.durationMs = Math.max(0, now() - startedAt);
        closeBlocks();
        reportMetrics();
        stream.push({ type: "done", reason: reason === "length" ? "length" : reason === "toolUse" ? "toolUse" : "stop", message });
        return;
      }
    })();
    return stream;
  };
}

