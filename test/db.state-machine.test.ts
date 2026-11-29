import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ORDER_STATUSES, TRANSITIONS } from "../src/orders/state-machine.ts";
import { migrate } from "../src/schema.ts";
import { freshPool, resetDb } from "./helpers.ts";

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

async function insertOrder(status = "pending"): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO orders (id, status, total_cents) VALUES ($1, $2, 0)", [id, status]);
  return id;
}

/** Force a row into a status without the trigger, to test the edges that start elsewhere. */
async function setStatusUnguarded(id: string, status: string): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("ALTER TABLE orders DISABLE TRIGGER orders_guard_trg");
    await c.query("UPDATE orders SET status = $2 WHERE id = $1", [id, status]);
    await c.query("ALTER TABLE orders ENABLE TRIGGER orders_guard_trg");
    await c.query("COMMIT");
  } finally {
    c.release();
  }
}

describe("order_transitions table", () => {
  it("holds exactly the edges the code declares", async () => {
    const { rows } = await pool.query("SELECT from_status, event, to_status FROM order_transitions");
    const db = rows.map((r) => `${r.from_status}|${r.event}|${r.to_status}`).sort();
    const code = TRANSITIONS.map(([f, e, t]) => `${f}|${e}|${t}`).sort();
    expect(db).toEqual(code);
  });

  it("is safe to migrate twice", async () => {
    await migrate(pool);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM order_transitions");
    expect(rows[0].n).toBe(TRANSITIONS.length);
  });
});

describe("the orders trigger", () => {
  it("only accepts a new order as pending", async () => {
    await expect(insertOrder("paid")).rejects.toThrow(/must start as pending/);
    await expect(insertOrder("pending")).resolves.toBeTypeOf("string");
  });

  it("allows every declared edge", async () => {
    for (const [from, , to] of TRANSITIONS) {
      const id = await insertOrder();
      if (from !== "pending") await setStatusUnguarded(id, from);
      await pool.query("UPDATE orders SET status = $2 WHERE id = $1", [id, to]);
      const { rows } = await pool.query("SELECT status FROM orders WHERE id = $1", [id]);
      expect(rows[0].status).toBe(to);
    }
  });

  it("refuses every status pair that is not an edge, from a raw UPDATE", async () => {
    let refused = 0;
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        if (from === to) continue;
        if (TRANSITIONS.some(([f, , t]) => f === from && t === to)) continue;
        const id = await insertOrder();
        if (from !== "pending") await setStatusUnguarded(id, from);
        await expect(pool.query("UPDATE orders SET status = $2 WHERE id = $1", [id, to])).rejects.toThrow(
          /illegal order transition/,
        );
        refused++;
      }
    }
    // 7 x 6 ordered pairs = 42, minus the 8 edges.
    expect(refused).toBe(34);
  });

  it("refuses to bring a cancelled order back", async () => {
    const id = await insertOrder();
    await pool.query("UPDATE orders SET status = 'cancelled' WHERE id = $1", [id]);
    await expect(pool.query("UPDATE orders SET status = 'pending' WHERE id = $1", [id])).rejects.toThrow(/cancelled -> pending/);
    await expect(pool.query("UPDATE orders SET status = 'paid' WHERE id = $1", [id])).rejects.toThrow(/illegal/);
  });

  it("writes the audit trail from the same trigger path", async () => {
    const id = await insertOrder();
    await pool.query("UPDATE orders SET status = 'reserved' WHERE id = $1", [id]);
    await pool.query("UPDATE orders SET status = 'paid' WHERE id = $1", [id]);
    const { rows } = await pool.query("SELECT event, from_status, to_status FROM order_events WHERE order_id = $1 ORDER BY id", [id]);
    expect(rows).toEqual([
      { event: "create", from_status: null, to_status: "pending" },
      { event: "reserve", from_status: "pending", to_status: "reserved" },
      { event: "pay", from_status: "reserved", to_status: "paid" },
    ]);
  });
});
