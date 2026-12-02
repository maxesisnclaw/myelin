import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COST_WINDOW_MS, TokenCost, loadPriceConfig } from "../src/stream/token-cost";

const dirs: string[] = [];
function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "myelin-cost-"));
  dirs.push(dir);
  return join(dir, "token-usage.jsonl");
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const PRICE = { inputPerM: 0.3, outputPerM: 1.2, cacheReadPerM: 0.006, cacheWritePerM: 0 };

describe("the 24 h token ledger", () => {
  test("counts only the last 24 hours, prices each kind, and reads in the display currency", () => {
    const now = 1_800_000_000_000;
    const ledger = new TokenCost({ price: PRICE, currencyRate: 7.2, currencySymbol: "¥", now: () => now });
    ledger.record("m", { input: 1_000_000, output: 100_000, cacheRead: 2_000_000, cacheWrite: 0 }, now - 1_000);
    ledger.record("m", { input: 9_000_000, output: 9_000_000 }, now - COST_WINDOW_MS - 10_000); // too old

    const window = ledger.window(now);
    expect(window.calls).toBe(1);
    expect(window.input).toBe(1_000_000);
    expect(window.inputM).toBe(1);
    expect(window.outputM).toBe(0.1);
    // 1M × 0.3USD + 0.1M × 1.2USD + 2M × 0.006USD = 0.432 USD → ¥3.11 (0.43 × 7.2 = 3.096)
    expect(window.usd).toBe(0.43);
    expect(window.local).toBe(3.1);
    expect(window.symbol).toBe("¥");
    expect(window.text).toBe("1.00M 输入 / 0.10M 输出 · ¥3.10");
    expect(window.from).not.toBeNull();
  });

  test("an empty window is 0.00, never a guess", () => {
    const ledger = new TokenCost({ price: PRICE, currencyRate: 7.2, currencySymbol: "¥" });
    const window = ledger.window(1_000);
    expect(window.calls).toBe(0);
    expect(window.local).toBe(0);
    expect(window.from).toBeNull();
  });

  test("appends one line per call and reloads the window after a restart", () => {
    const file = tempFile();
    const now = 1_700_000_000_000;
    const first = new TokenCost({ file, price: PRICE, now: () => now });
    first.record("model-a", { input: 1200, output: 340, cacheRead: 5600 }, now - 5_000);
    first.record("model-a", { input: 10, output: 20 }, now - 4_000);

    const second = new TokenCost({ file, price: PRICE, now: () => now });
    expect(second.size).toBe(2);
    const window = second.window(now);
    expect(window.calls).toBe(2);
    expect(window.input).toBe(1210);
    expect(window.output).toBe(360);
    expect(window.cacheRead).toBe(5600);
  });

  test("prices and currency come from MYELIN_* and fall back to the PZ_* names", () => {
    const env: Record<string, string> = {
      PZ_PRICE_INPUT_PER_M: "0.3",
      PZ_PRICE_OUTPUT_PER_M: "1.2",
      PZ_PRICE_CACHE_READ_PER_M: "0.006",
      PZ_CURRENCY_RATE: "7.2",
      PZ_CURRENCY_SYMBOL: "¥",
    };
    const fromPz = loadPriceConfig((key) => env[key]);
    expect(fromPz.price).toEqual({ inputPerM: 0.3, outputPerM: 1.2, cacheReadPerM: 0.006, cacheWritePerM: 0 });
    expect(fromPz.currencySymbol).toBe("¥");

    const overridden = loadPriceConfig((key) => (key === "MYELIN_PRICE_INPUT_PER_M" ? "1" : env[key]));
    expect(overridden.price.inputPerM).toBe(1);
    expect(loadPriceConfig(() => undefined).price.inputPerM).toBe(0);
  });
});
