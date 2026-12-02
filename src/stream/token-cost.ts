/**
 * What the last 24 hours of thinking cost, from one JSON line per model call.
 *
 * The prices are configuration, not folklore: `MYELIN_PRICE_*` (USD per million tokens) and
 * `MYELIN_CURRENCY_RATE` / `MYELIN_CURRENCY_SYMBOL` are the numbers the endpoint bills this model at and the
 * currency the owner reads them in. An unpriced install simply shows 0.00 — it never guesses.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export interface TokenPrices {
  inputPerM: number;
  outputPerM: number;
  cacheReadPerM: number;
  cacheWritePerM: number;
}

export interface UsageDelta {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface UsageRecord {
  at: number;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface CostWindow {
  /** Calls inside the window. */
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The same figures in millions, two decimals (`M` = million). */
  inputM: number;
  outputM: number;
  cacheReadM: number;
  cacheWriteM: number;
  /** What those tokens cost: USD and the display currency, two decimals. */
  usd: number;
  local: number;
  symbol: string;
  /** `0.31M 输入 / 0.05M 输出 · ¥0.42` — the one line the AI card shows. */
  text: string;
  from: string | null;
  to: string | null;
}

export interface TokenCostOptions {
  /** JSON-lines ledger; null keeps it in memory only. */
  file?: string | null;
  price?: TokenPrices;
  currencyRate?: number;
  currencySymbol?: string;
  now?: () => number;
}

export const COST_WINDOW_MS = 24 * 60 * 60_000;
export const EMPTY_PRICES: TokenPrices = { inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 };

const round2 = (value: number): number => Math.round(value * 100) / 100;
const millions = (tokens: number): number => round2(tokens / 1_000_000);

function positive(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** Prices and currency from the environment, each falling back to the `PZ_*` name an older install had. */
export function loadPriceConfig(read: (key: string) => string | undefined): {
  price: TokenPrices;
  currencyRate: number;
  currencySymbol: string;
} {
  const first = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = read(key);
      if (value !== undefined && value.trim() !== "") return value;
    }
    return undefined;
  };
  return {
    price: {
      inputPerM: positive(first("MYELIN_PRICE_INPUT_PER_M", "PZ_PRICE_INPUT_PER_M")) ?? 0,
      outputPerM: positive(first("MYELIN_PRICE_OUTPUT_PER_M", "PZ_PRICE_OUTPUT_PER_M")) ?? 0,
      cacheReadPerM: positive(first("MYELIN_PRICE_CACHE_READ_PER_M", "PZ_PRICE_CACHE_READ_PER_M")) ?? 0,
      cacheWritePerM: positive(first("MYELIN_PRICE_CACHE_WRITE_PER_M", "PZ_PRICE_CACHE_WRITE_PER_M")) ?? 0,
    },
    currencyRate: positive(first("MYELIN_CURRENCY_RATE", "PZ_CURRENCY_RATE")) ?? 1,
    currencySymbol: first("MYELIN_CURRENCY_SYMBOL", "PZ_CURRENCY_SYMBOL")?.trim() || "$",
  };
}

export class TokenCost {
  private readonly file: string | null;
  private readonly price: TokenPrices;
  private readonly currencyRate: number;
  private readonly currencySymbol: string;
  private readonly now: () => number;
  private records: UsageRecord[] = [];

  constructor(options: TokenCostOptions = {}) {
    this.file = options.file ?? null;
    this.price = options.price ?? EMPTY_PRICES;
    this.currencyRate = options.currencyRate ?? 1;
    this.currencySymbol = options.currencySymbol ?? "$";
    this.now = options.now ?? (() => Date.now());
    if (this.file !== null && existsSync(this.file)) this.records = readLedger(this.file);
  }

  /** One model call: appended to the ledger file and kept for the rolling window. */
  record(model: string, usage: UsageDelta, at = this.now()): UsageRecord {
    const record: UsageRecord = {
      at,
      model,
      input: Math.max(0, usage.input ?? 0),
      output: Math.max(0, usage.output ?? 0),
      cacheRead: Math.max(0, usage.cacheRead ?? 0),
      cacheWrite: Math.max(0, usage.cacheWrite ?? 0),
    };
    this.records.push(record);
    if (this.records.length > 20_000) this.records = this.records.filter((entry) => entry.at > at - 2 * COST_WINDOW_MS);
    if (this.file !== null) {
      mkdirSync(dirname(this.file), { recursive: true });
      appendFileSync(this.file, `${JSON.stringify(record)}\n`, "utf8");
    }
    return record;
  }

  /** Everything recorded in `(now - 24h, now]`, priced. */
  window(at = this.now()): CostWindow {
    const from = at - COST_WINDOW_MS;
    const counted = this.records.filter((entry) => entry.at > from && entry.at <= at);
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    for (const entry of counted) {
      input += entry.input;
      output += entry.output;
      cacheRead += entry.cacheRead;
      cacheWrite += entry.cacheWrite;
    }
    const usd = round2(
      (input / 1_000_000) * this.price.inputPerM +
        (output / 1_000_000) * this.price.outputPerM +
        (cacheRead / 1_000_000) * this.price.cacheReadPerM +
        (cacheWrite / 1_000_000) * this.price.cacheWritePerM,
    );
    const local = round2(usd * this.currencyRate);
    const inputM = millions(input);
    const outputM = millions(output);
    return {
      calls: counted.length,
      input,
      output,
      cacheRead,
      cacheWrite,
      inputM,
      outputM,
      cacheReadM: millions(cacheRead),
      cacheWriteM: millions(cacheWrite),
      usd,
      local,
      symbol: this.currencySymbol,
      text: `${inputM.toFixed(2)}M 输入 / ${outputM.toFixed(2)}M 输出 · ${this.currencySymbol}${local.toFixed(2)}`,
      from: counted.length > 0 ? new Date(Math.min(...counted.map((entry) => entry.at))).toISOString() : null,
      to: counted.length > 0 ? new Date(Math.max(...counted.map((entry) => entry.at))).toISOString() : null,
    };
  }

  get size(): number {
    return this.records.length;
  }
}

function readLedger(file: string): UsageRecord[] {
  const records: UsageRecord[] = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (line.trim() === "") continue;
    try {
      const parsed = JSON.parse(line) as Partial<UsageRecord>;
      if (typeof parsed.at !== "number" || typeof parsed.model !== "string") continue;
      records.push({
        at: parsed.at,
        model: parsed.model,
        input: Number(parsed.input ?? 0),
        output: Number(parsed.output ?? 0),
        cacheRead: Number(parsed.cacheRead ?? 0),
        cacheWrite: Number(parsed.cacheWrite ?? 0),
      });
    } catch {
      // a half-written last line after a crash must not cost the whole window
    }
  }
  return records;
}
