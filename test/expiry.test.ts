import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sweepExpired } from "../src/inventory/expiry.ts";
import { PessimisticStrategy } from "../src/inventory/strategies.ts";
import { applyEvent } from "../src/orders/transitions.ts";
import { withTx } from "../src/pg.ts";
import { ReservationExpiredError } from "../src/errors.ts";
import { addPendingOrder, addProduct, freshPool, inOneHour, resetDb, stockOf } from "./helpers.ts";

let pool: Pool;

beforeAll(async () => {
  pool = await freshPool(20);
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetDb(pool);
});

const past = (): Date => new Date(Date.now() - 5000);

async function reserve(sku: string, qty: number, expiresAt: Date): Promise<string> {
  const order = await addPendingOrder(pool);
  const out = await new PessimisticStrategy(pool).reserve(order, [{ sku, qty }], expiresAt);
  expect(out.ok).toBe(true);
  return order;
}

describe("reservation expiry", () => {
  it("returns stock and expires an order whose hold ran out", async () => {
    await addProduct(pool, "A", 10);
    const order = await reserve("A", 4, past());
    expect((await stockOf(pool, "A")).on_hand).toBe(6);

    expect(await sweepExpired(pool)).toBe(1);

    expect((await stockOf(pool, "A")).on_hand).toBe(10);
    const o = await pool.query("SELECT status FROM orders WHERE id = $1", [order]);
    expect(o.rows[0].status).toBe("expired");
    const r = await pool.query("SELECT status FROM reservations WHERE order_id = $1", [order]);
    expect(r.rows[0].status).toBe("expired");
  });

  it("leaves a live hold alone", async () => {
    await addProduct(pool, "A", 10);
    await reserve("A", 4, inOneHour());
    expect(await sweepExpired(pool)).toBe(0);
    expect((await stockOf(pool, "A")).on_hand).toBe(6);
  });

  it("is idempotent: a second sweep finds nothing and returns no stock twice", async () => {
    await addProduct(pool, "A", 10);
    await reserve("A", 4, past());
    await sweepExpired(pool);
    expect(await sweepExpired(pool)).toBe(0);
    expect((await stockOf(pool, "A")).on_hand).toBe(10);
  });

  it("works through more orders than one batch", async () => {
    await addProduct(pool, "A", 100);
    for (let i = 0; i < 12; i++) await reserve("A", 1, past());
    expect(await sweepExpired(pool, 5)).toBe(12);
    expect((await stockOf(pool, "A")).on_hand).toBe(100);
  });

  it("lets two sweepers run together without returning stock twice", async () => {
    await addProduct(pool, "A", 100);
    for (let i = 0; i < 30; i++) await reserve("A", 1, past());
    const counts = await Promise.all([sweepExpired(pool, 4), sweepExpired(pool, 4), sweepExpired(pool, 4)]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(30);
    expect((await stockOf(pool, "A")).on_hand).toBe(100);
  });

  it("makes stock available to the next buyer", async () => {
    await addProduct(pool, "A", 1);
    await reserve("A", 1, past());
    const second = await addPendingOrder(pool);
    const strategy = new PessimisticStrategy(pool);
    expect(await strategy.reserve(second, [{ sku: "A", qty: 1 }], inOneHour())).toMatchObject({ ok: false, reason: "insufficient" });
    await sweepExpired(pool);
    expect(await strategy.reserve(second, [{ sku: "A", qty: 1 }], inOneHour())).toEqual({ ok: true });
  });

  it("refuses to pay an order whose hold has lapsed, even before the sweep runs", async () => {
    await addProduct(pool, "A", 5);
    const order = await reserve("A", 1, past());
    await expect(withTx(pool, (c) => applyEvent(c, order, "pay"))).rejects.toThrow(ReservationExpiredError);
    expect((await stockOf(pool, "A")).on_hand).toBe(4);
    await sweepExpired(pool);
    expect((await stockOf(pool, "A")).on_hand).toBe(5);
  });

  it("does not expire an order that was paid while the sweep ran", async () => {
    await addProduct(pool, "A", 5);
    const order = await reserve("A", 1, inOneHour());
    await withTx(pool, (c) => applyEvent(c, order, "pay"));
    await pool.query("UPDATE orders SET reserve_expires_at = now() - interval '1 second' WHERE id = $1", [order]);
    expect(await sweepExpired(pool)).toBe(0);
    const o = await pool.query("SELECT status FROM orders WHERE id = $1", [order]);
    expect(o.rows[0].status).toBe("paid");
  });
});
