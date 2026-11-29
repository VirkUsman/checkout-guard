import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  NaiveStrategy,
  OptimisticStrategy,
  PessimisticStrategy,
  type Line,
  type ReserveOutcome,
  type ReserveStrategy,
} from "../src/inventory/strategies.ts";
import { makePool } from "../src/pg.ts";
import { addPendingOrder, addProduct, inOneHour, resetDb, testConfig } from "./helpers.ts";
import { migrate } from "../src/schema.ts";

// One connection per buyer, so every buyer really is in flight at the same time.
const BUYERS = 200;
const STOCK = 40;
let pool: Pool;

beforeAll(async () => {
  pool = makePool(testConfig().databaseUrl, BUYERS);
  await migrate(pool);
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetDb(pool);
});

interface Run {
  outcomes: Array<ReserveOutcome | "contended">;
}

async function race(strategy: ReserveStrategy, baskets: Line[][]): Promise<Run> {
  const orders = await Promise.all(baskets.map((b) => addPendingOrder(pool, b)));
  const outcomes = await Promise.all(
    baskets.map(async (lines, i): Promise<ReserveOutcome | "contended"> => {
      try {
        return await strategy.reserve(orders[i] as string, lines, inOneHour());
      } catch (err) {
        if ((err as Error).name === "ContentionError") return "contended";
        throw err;
      }
    }),
  );
  return { outcomes };
}

/** Per sku: what is left plus what is held must equal what we started with. Returns the oversold units. */
async function audit(initial: Record<string, number>): Promise<{ oversold: number; negative: number }> {
  let oversold = 0;
  let negative = 0;
  for (const [sku, start] of Object.entries(initial)) {
    const stock = await pool.query("SELECT on_hand FROM products WHERE sku = $1", [sku]);
    const held = await pool.query("SELECT COALESCE(sum(qty), 0)::int AS n FROM reservations WHERE sku = $1", [sku]);
    const reserved = held.rows[0].n as number;
    if (reserved > start) oversold += reserved - start;
    if (stock.rows[0].on_hand < 0) negative++;
    // Lost updates show as on_hand + reserved != start.
    if (stock.rows[0].on_hand + reserved !== start) oversold = Math.max(oversold, 1);
  }
  return { oversold, negative };
}

const strategies: Array<[string, () => ReserveStrategy]> = [
  ["pessimistic (SELECT FOR UPDATE)", () => new PessimisticStrategy(pool)],
  ["optimistic (version + retry)", () => new OptimisticStrategy(pool, { maxRetries: 500 })],
];

describe.each(strategies)("%s", (name, make) => {
  it(`sells exactly ${STOCK} of ${STOCK} when ${BUYERS} buyers want one each`, async () => {
    await addProduct(pool, "HOT", STOCK);
    const strategy = make();
    const { outcomes } = await race(strategy, Array.from({ length: BUYERS }, () => [{ sku: "HOT", qty: 1 }]));

    const won = outcomes.filter((o) => typeof o === "object" && o.ok).length;
    const soldOut = outcomes.filter((o) => typeof o === "object" && !o.ok && o.reason === "insufficient").length;
    const contended = outcomes.filter((o) => o === "contended").length;
    const audited = await audit({ HOT: STOCK });

    console.log(
      `[${name}] won=${won} soldOut=${soldOut} contended=${contended} attempts=${strategy.stats.attempts} ` +
        `retries=${strategy.stats.retries} lockWaits=${strategy.stats.lockWaits} lockWaitMs=${strategy.stats.lockWaitMs.toFixed(0)}`,
    );
    expect(audited).toEqual({ oversold: 0, negative: 0 });
    expect(contended).toBe(0);
    expect(won).toBe(STOCK);
    expect(soldOut).toBe(BUYERS - STOCK);
  });

  it("never oversells when baskets overlap on several skus", async () => {
    const initial = { S1: 30, S2: 30, S3: 30 };
    for (const [sku, n] of Object.entries(initial)) await addProduct(pool, sku, n);
    const skus = Object.keys(initial);
    // Deterministic spread of one-, two- and three-line baskets in mixed order, so lock order matters.
    const baskets: Line[][] = Array.from({ length: 120 }, (_, i) => {
      const picks = [skus[i % 3], skus[(i + 1) % 3], skus[(i + 2) % 3]].slice(0, (i % 3) + 1) as string[];
      return picks.map((sku) => ({ sku, qty: 1 + (i % 2) }));
    });
    const strategy = make();
    const { outcomes } = await race(strategy, baskets);

    expect(outcomes.filter((o) => o === "contended")).toHaveLength(0);
    expect(await audit(initial)).toEqual({ oversold: 0, negative: 0 });
    const orders = await pool.query("SELECT count(*)::int AS n FROM orders WHERE status = 'reserved'");
    expect(orders.rows[0].n).toBe(outcomes.filter((o) => typeof o === "object" && o.ok).length);
  });
});

describe("the harness itself", () => {
  it("notices oversell when the strategy has no lock and no version", async () => {
    await addProduct(pool, "HOT", STOCK);
    const { outcomes } = await race(new NaiveStrategy(pool), Array.from({ length: BUYERS }, () => [{ sku: "HOT", qty: 1 }]));
    const won = outcomes.filter((o) => typeof o === "object" && o.ok).length;
    const audited = await audit({ HOT: STOCK });
    console.log(`[naive] won=${won} for ${STOCK} in stock, oversold=${audited.oversold}`);
    expect(won).toBeGreaterThan(STOCK);
    expect(audited.oversold).toBeGreaterThan(0);
  });

  it("gives up with a ContentionError when the retry budget is too small", async () => {
    await addProduct(pool, "HOT", 1000);
    const strategy = new OptimisticStrategy(pool, { maxRetries: 0 });
    const { outcomes } = await race(strategy, Array.from({ length: 100 }, () => [{ sku: "HOT", qty: 1 }]));
    const contended = outcomes.filter((o) => o === "contended").length;
    expect(contended).toBeGreaterThan(0);
    expect(strategy.stats.exhausted).toBe(contended);
    // Giving up is a lost sale and never an oversell.
    expect((await audit({ HOT: 1000 })).oversold).toBe(0);
  });
});
