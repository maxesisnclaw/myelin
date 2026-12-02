/**
 * L2 drill-down into the raw state. Summaries can lie; the raw dictionary cannot. A path query walks
 * dot fields and array indices, and anything large is cut down before it reaches the model's context.
 */

export interface InspectOptions {
  maxItems?: number;
  maxBytes?: number;
}

export interface KeySummary {
  key: string;
  type: string;
}

export interface InspectResult {
  path: string;
  found: boolean;
  type: string;
  value?: unknown;
  keys?: KeySummary[];
  length?: number;
  note?: string;
  error?: string;
}

type Segment =
  | { kind: "key"; name: string }
  | { kind: "index"; from: number; to: number };

const DEFAULT_MAX_ITEMS = 20;
const DEFAULT_MAX_BYTES = 4000;
const MAX_KEY_SUMMARIES = 60;

export class InspectPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InspectPathError";
  }
}

export function parsePath(query: string): Segment[] {
  const segments: Segment[] = [];
  const pattern = /([A-Za-z0-9_$-]+)|\[([0-9]+)(?:\.\.([0-9]+))?\]/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(query)) !== null) {
    let expected = cursor;
    if (query[expected] === ".") expected += 1;
    if (match.index !== expected) {
      throw new InspectPathError(`cannot parse path near "${query.slice(cursor)}"`);
    }
    cursor = pattern.lastIndex;
    if (match[1] !== undefined) {
      segments.push({ kind: "key", name: match[1] });
      continue;
    }
    const from = Number(match[2]);
    const to = match[3] === undefined ? from : Number(match[3]);
    if (to < from) throw new InspectPathError(`array range ${from}..${to} runs backwards`);
    segments.push({ kind: "index", from, to });
  }
  if (cursor !== query.length) {
    throw new InspectPathError(`cannot parse path near "${query.slice(cursor)}"`);
  }
  return segments;
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function summarizeKeys(value: unknown): KeySummary[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  return Object.keys(value)
    .slice(0, MAX_KEY_SUMMARIES)
    .map((key) => ({ key, type: typeOf((value as Record<string, unknown>)[key]) }));
}

function describe(value: unknown, maxItems: number, maxBytes: number): InspectResult {
  const result: InspectResult = { path: "", found: true, type: typeOf(value) };

  if (Array.isArray(value)) {
    result.length = value.length;
    if (value.length > maxItems) {
      result.value = value.slice(0, maxItems);
      result.note = `showing first ${maxItems} of ${value.length} items`;
    } else {
      result.value = value;
    }
    return result;
  }

  if (typeof value === "object" && value !== null) {
    const serialized = JSON.stringify(value);
    result.keys = summarizeKeys(value);
    if (serialized !== undefined && serialized.length <= maxBytes) {
      result.value = value;
    } else {
      result.note = `object is ${serialized?.length ?? 0} bytes; showing its keys only`;
    }
    return result;
  }

  result.value = value;
  return result;
}

export function inspectRaw(raw: unknown, pathQuery: string, options: InspectOptions = {}): InspectResult {
  const maxItems = options.maxItems ?? DEFAULT_MAX_ITEMS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const query = pathQuery.trim();
  const path = query;

  let segments: Segment[];
  try {
    segments = parsePath(query);
  } catch (error) {
    return { path, found: false, type: "invalid", error: error instanceof Error ? error.message : String(error) };
  }

  if (segments.length === 0) {
    const result = describe(raw, maxItems, maxBytes);
    return { ...result, path: "" };
  }

  let current: unknown = raw;
  const walked: string[] = [];

  for (const segment of segments) {
    if (segment.kind === "key") {
      if (typeof current !== "object" || current === null || Array.isArray(current)) {
        return {
          path,
          found: false,
          type: typeOf(current),
          error: `cannot read field "${segment.name}" from a ${typeOf(current)} at "${walked.join(".")}"`,
        };
      }
      const record = current as Record<string, unknown>;
      if (!(segment.name in record)) {
        return {
          path,
          found: false,
          type: "missing",
          error: `no field "${segment.name}" at "${walked.join(".") || "<root>"}"; available: ${Object.keys(record).slice(0, 30).join(", ")}`,
        };
      }
      current = record[segment.name];
      walked.push(segment.name);
      continue;
    }

    if (!Array.isArray(current)) {
      return {
        path,
        found: false,
        type: typeOf(current),
        error: `cannot index into a ${typeOf(current)} at "${walked.join(".")}"`,
      };
    }
    if (segment.from >= current.length) {
      return {
        path,
        found: false,
        type: "missing",
        error: `index ${segment.from} is outside an array of ${current.length} items at "${walked.join(".")}"`,
      };
    }
    const end = Math.min(segment.to, current.length - 1);
    current = current.slice(segment.from, end + 1);
    walked.push(`[${segment.from}..${end}]`);
  }

  const described = describe(current, maxItems, maxBytes);
  const prefix = walked.join(".").replace(/\.\[/g, "[");
  return { ...described, path: prefix.length > 0 ? prefix : path };
}
