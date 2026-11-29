import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OptimisticStrategy, PessimisticStrategy, type ReserveStrategy } from "../src/inventory/strategies.ts";
import { IllegalTransitionError } from "../src/orders/state-machine.ts";
import { addPendingOrder, addProduct, freshPool, inOneHour, resetDb, stockOf } from "./helpers.ts";

let pool: Pool;

beforeAll(async () => {
  pool = await freshPool();
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetDb(pool);
});

const strategies: Array<[string, () => ReserveStrategy]> = [
  ["pessimistic", () => new PessimisticStrategy(pool)],
  ["optimistic", () => new OptimisticStrategy(pool, { maxRetries: 10 })],
];

describe.each(strategies)("%s reserve", (_name, make) => {
  it("takes stock, writes the hold and moves the order to reserved", async () => {
    await addProduct(pool, "A", 5);
    const order = await addPendingOrder(pool);
    const out = await make().reserve(order, [{ sku: "A", qty: 2 }], inOneHour());
    expect(out).toEqual({ ok: true });
    expect((await stockOf(pool, "A")).on_hand).toBe(3);
    const o = await pool.query("SELECT status, reserve_expires_at FROM orders WHERE id = $1", [order]);
    expect(o.rows[0].status).toBe("reserved");
    expect(o.rows[0].reserve_expires_at).not.toBeNull();
    const r = await pool.query("SELECT sku, qty, status FROM reservations WHERE order_id = $1", [order]);
    expect(r.rows).toEqual([{ sku: "A", qty: 2, status: "held" }]);
  });

  it("refuses when there is not enough and changes nothing", async () => {
    await addProduct(pool, "A", 1);
    const order = await addPendingOrder(pool);
    const out = await make().reserve(order, [{ sku: "A", qty: 2 }], inOneHour());
    expect(out).toEqual({ ok: false, reason: "insufficient", sku: "A" });
    expect((await stockOf(pool, "A")).on_hand).toBe(1);
    const o = await pool.query("SELECT status FROM orders WHERE id = $1", [order]);
    expect(o.rows[0].status).toBe("pending");
  });

  it("takes all lines or none: a short second line gives the first one back", async () => {
    await addProduct(pool, "A", 5);
    await addProduct(pool, "B", 1);
    const order = await addPendingOrder(pool);
    const out = await make().reserve(
      order,
      [
        { sku: "A", qty: 3 },
        { sku: "B", qty: 2 },
      ],
      inOneHour(),
    );
    expect(out).toMatchObject({ ok: false, reason: "insufficient", sku: "B" });
    expect((await stockOf(pool, "A")).on_hand).toBe(5);
    const r = await pool.query("SELECT count(*)::int AS n FROM reservations");
    expect(r.rows[0].n).toBe(0);
  });

  it("reports an unknown sku", async () => {
    const order = await addPendingOrder(pool);
    expect(await make().reserve(order, [{ sku: "NOPE", qty: 1 }], inOneHour())).toEqual({
      ok: false,
      reason: "unknown_sku",
      sku: "NOPE",
    });
  });

  it("merges a sku that appears twice", async () => {
    await addProduct(pool, "A", 5);
    const order = await addPendingOrder(pool);
    await make().reserve(order, [{ sku: "A", qty: 1 }, { sku: "A", qty: 2 }], inOneHour());
    expect((await stockOf(pool, "A")).on_hand).toBe(2);
  });

  it("will not reserve an order twice", async () => {
    await addProduct(pool, "A", 5);
    const order = await addPendingOrder(pool);
    const s = make();
    await s.reserve(order, [{ sku: "A", qty: 1 }], inOneHour());
    await expect(s.reserve(order, [{ sku: "A", qty: 1 }], inOneHour())).rejects.toThrow(IllegalTransitionError);
    expect((await stockOf(pool, "A")).on_hand).toBe(4);
  });
});
