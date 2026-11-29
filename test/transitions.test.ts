import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PessimisticStrategy } from "../src/inventory/strategies.ts";
import { IllegalTransitionError, type OrderEvent } from "../src/orders/state-machine.ts";
import { applyEvent } from "../src/orders/transitions.ts";
import { withTx } from "../src/pg.ts";
import { NotFoundError } from "../src/errors.ts";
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
  await addProduct(pool, "A", 10);
});

const fire = (id: string, event: OrderEvent) => withTx(pool, (c) => applyEvent(c, id, event));

async function reservedOrder(qty = 3): Promise<string> {
  const id = await addPendingOrder(pool);
  await new PessimisticStrategy(pool).reserve(id, [{ sku: "A", qty }], inOneHour());
  return id;
}

async function resStatus(id: string): Promise<string> {
  const r = await pool.query("SELECT status FROM reservations WHERE order_id = $1", [id]);
  return r.rows[0].status;
}

describe("applyEvent stock effects", () => {
  it("pay commits the hold and keeps the stock taken", async () => {
    const id = await reservedOrder();
    await fire(id, "pay");
    expect(await resStatus(id)).toBe("committed");
    expect((await stockOf(pool, "A")).on_hand).toBe(7);
  });

  it("cancel from reserved releases the stock", async () => {
    const id = await reservedOrder();
    await fire(id, "cancel");
    expect(await resStatus(id)).toBe("released");
    expect((await stockOf(pool, "A")).on_hand).toBe(10);
  });

  it("cancel from pending has no stock to give back", async () => {
    const id = await addPendingOrder(pool);
    await fire(id, "cancel");
    expect((await stockOf(pool, "A")).on_hand).toBe(10);
  });

  it("refund after payment returns the stock, refund after fulfilment does not", async () => {
    const paid = await reservedOrder(2);
    await fire(paid, "pay");
    await fire(paid, "refund");
    expect(await resStatus(paid)).toBe("returned");
    expect((await stockOf(pool, "A")).on_hand).toBe(10);

    const shipped = await reservedOrder(2);
    await fire(shipped, "pay");
    await fire(shipped, "fulfil");
    await fire(shipped, "refund");
    expect(await resStatus(shipped)).toBe("committed");
    expect((await stockOf(pool, "A")).on_hand).toBe(8);
  });

  it("bumps the version on every stock change, so optimistic buyers notice returns too", async () => {
    const id = await reservedOrder();
    const before = (await stockOf(pool, "A")).version;
    await fire(id, "cancel");
    expect((await stockOf(pool, "A")).version).toBe(before + 1);
  });
});

describe("applyEvent refusals", () => {
  it("refuses an illegal edge and leaves everything as it was", async () => {
    const id = await reservedOrder();
    await expect(fire(id, "fulfil")).rejects.toThrow(IllegalTransitionError);
    await expect(fire(id, "refund")).rejects.toThrow(/cannot refund an order that is reserved/);
    expect(await resStatus(id)).toBe("held");
  });

  it("will not act twice on a terminal order", async () => {
    const id = await reservedOrder();
    await fire(id, "cancel");
    await expect(fire(id, "cancel")).rejects.toThrow(IllegalTransitionError);
    await expect(fire(id, "pay")).rejects.toThrow(IllegalTransitionError);
    expect((await stockOf(pool, "A")).on_hand).toBe(10);
  });

  it("reports a missing order", async () => {
    await expect(fire(randomUUID(), "pay")).rejects.toThrow(NotFoundError);
  });

  it("serialises two events racing on one order: exactly one wins", async () => {
    const id = await reservedOrder();
    const results = await Promise.allSettled([fire(id, "pay"), fire(id, "cancel"), fire(id, "pay")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const o = await pool.query("SELECT status FROM orders WHERE id = $1", [id]);
    const stock = (await stockOf(pool, "A")).on_hand;
    expect(stock).toBe(o.rows[0].status === "paid" ? 7 : 10);
  });
});

describe("outbox", () => {
  it("queues one delivery per endpoint with each change, and none for a rolled-back one", async () => {
    for (const url of ["http://a.invalid/", "http://b.invalid/"]) {
      await pool.query("INSERT INTO webhook_endpoints (id, url, secret) VALUES ($1, $2, 's')", [randomUUID(), url]);
    }
    const id = await reservedOrder();
    const q = () => pool.query("SELECT event_type, payload FROM webhook_deliveries ORDER BY created_at, event_type");
    expect((await q()).rows.map((r) => r.event_type)).toEqual(["order.reserved", "order.reserved"]);

    await expect(withTx(pool, async (c) => {
      await applyEvent(c, id, "pay");
      throw new Error("boom");
    })).rejects.toThrow("boom");
    expect((await q()).rowCount).toBe(2);

    await fire(id, "pay");
    const rows = (await q()).rows;
    expect(rows).toHaveLength(4);
    const paid = rows.find((r) => r.event_type === "order.paid");
    expect(paid?.payload.data).toMatchObject({ orderId: id, status: "paid", previousStatus: "reserved" });
  });
});
