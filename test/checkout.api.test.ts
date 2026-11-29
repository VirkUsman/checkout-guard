import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Db } from "../src/db.ts";
import { ExpiryWorker } from "../src/inventory/expiry.worker.ts";
import type { LockStrategyName } from "../src/config.ts";
import { resetDb, startApi, type Api } from "./helpers.ts";

describe.each<LockStrategyName>(["pessimistic", "optimistic"])("checkout API (%s)", (lockStrategy) => {
  let api: Api;
  let db: Pool;

  beforeAll(async () => {
    api = await startApi({ lockStrategy });
    db = api.app.get(Db).pool;
  });
  afterAll(async () => {
    await api.close();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  async function product(sku: string, stock: number, priceCents = 2500): Promise<void> {
    const r = await api.call("POST", "/products", { sku, name: sku, priceCents, stock });
    expect(r.status).toBe(201);
  }

  async function cartWith(...items: Array<[string, number]>): Promise<string> {
    const { body } = await api.call("POST", "/carts", {});
    for (const [sku, qty] of items) expect((await api.call("POST", `/carts/${body.id}/items`, { sku, qty })).status).toBe(201);
    return body.id as string;
  }

  const onHand = async (sku: string): Promise<number> => (await api.call("GET", `/products/${sku}`)).body.onHand;

  it("takes a cart through reserve, pay, fulfil and refund", async () => {
    await product("MUG", 10, 1500);
    await product("TEE", 5, 2500);
    const cart = await cartWith(["MUG", 2], ["TEE", 1]);

    const placed = await api.call("POST", `/carts/${cart}/checkout`);
    expect(placed.status).toBe(201);
    expect(placed.body).toMatchObject({ status: "reserved", totalCents: 5500, cartId: cart });
    expect(placed.body.items).toEqual([
      { sku: "MUG", qty: 2, priceCents: 1500, reservation: "held" },
      { sku: "TEE", qty: 1, priceCents: 2500, reservation: "held" },
    ]);
    expect(placed.body.allowedEvents).toEqual(["pay", "cancel", "expire"]);
    expect(await onHand("MUG")).toBe(8);

    const id = placed.body.id as string;
    expect((await api.call("POST", `/orders/${id}/pay`)).body.status).toBe("paid");
    expect((await api.call("POST", `/orders/${id}/fulfil`)).body.status).toBe("fulfilled");
    const refunded = await api.call("POST", `/orders/${id}/refund`);
    expect(refunded.body.status).toBe("refunded");
    // Shipped goods are not put back on the shelf.
    expect(await onHand("MUG")).toBe(8);

    const history = await api.call("GET", `/orders/${id}/events`);
    expect(history.body.map((e: { to: string }) => e.to)).toEqual(["pending", "reserved", "paid", "fulfilled", "refunded"]);
  });

  it("gives stock back when a reserved order is cancelled, and when a paid one is refunded", async () => {
    await product("MUG", 4);
    const a = (await api.call("POST", `/carts/${await cartWith(["MUG", 3])}/checkout`)).body.id;
    expect(await onHand("MUG")).toBe(1);
    await api.call("POST", `/orders/${a}/cancel`);
    expect(await onHand("MUG")).toBe(4);

    const b = (await api.call("POST", `/carts/${await cartWith(["MUG", 3])}/checkout`)).body.id;
    await api.call("POST", `/orders/${b}/pay`);
    await api.call("POST", `/orders/${b}/refund`);
    expect(await onHand("MUG")).toBe(4);
  });

  it("answers 409 insufficient_stock, names the sku and leaves stock alone", async () => {
    await product("MUG", 2);
    await product("TEE", 1);
    const cart = await cartWith(["MUG", 1], ["TEE", 2]);
    const res = await api.call("POST", `/carts/${cart}/checkout`);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "insufficient_stock", sku: "TEE" });
    expect(await onHand("MUG")).toBe(2);
    const order = await api.call("GET", `/orders/${res.body.orderId}`);
    expect(order.body.status).toBe("cancelled");
    // The cart is free again once the stock is there.
    await db.query("UPDATE products SET on_hand = 5 WHERE sku = 'TEE'");
    expect((await api.call("POST", `/carts/${cart}/checkout`)).status).toBe(201);
  });

  it("replays a checkout under the same key and makes one order", async () => {
    await product("MUG", 5);
    const cart = await cartWith(["MUG", 2]);
    const key = randomUUID();
    const first = await api.call("POST", `/carts/${cart}/checkout`, undefined, { "idempotency-key": key });
    const second = await api.call("POST", `/carts/${cart}/checkout`, undefined, { "idempotency-key": key });
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(second.body).toEqual(first.body);
    expect((await db.query("SELECT count(*)::int AS n FROM orders")).rows[0].n).toBe(1);
    expect(await onHand("MUG")).toBe(3);
  });

  it("will not check the same cart out twice under two different keys", async () => {
    await product("MUG", 5);
    const cart = await cartWith(["MUG", 1]);
    expect((await api.call("POST", `/carts/${cart}/checkout`)).status).toBe(201);
    const again = await api.call("POST", `/carts/${cart}/checkout`);
    expect(again.status).toBe(409);
    expect(await onHand("MUG")).toBe(4);
    const add = await api.call("POST", `/carts/${cart}/items`, { sku: "MUG", qty: 1 });
    expect(add.status).toBe(409);
    expect(add.body.error).toBe("cart_checked_out");
  });

  it("adds to an existing line and removes a line", async () => {
    await product("MUG", 5);
    const cart = await cartWith(["MUG", 1]);
    const added = await api.call("POST", `/carts/${cart}/items`, { sku: "MUG", qty: 2 });
    expect(added.body.items).toEqual([{ sku: "MUG", qty: 3, priceCents: 2500 }]);
    expect(added.body.totalCents).toBe(7500);
    const removed = await api.call("DELETE", `/carts/${cart}/items/MUG`);
    expect(removed.body.items).toEqual([]);
    expect((await api.call("DELETE", `/carts/${cart}/items/MUG`)).status).toBe(404);
  });

  it("refuses an empty cart, an unknown cart and an unknown product", async () => {
    const { body } = await api.call("POST", "/carts", {});
    expect((await api.call("POST", `/carts/${body.id}/checkout`)).status).toBe(422);
    expect((await api.call("POST", `/carts/${randomUUID()}/checkout`)).status).toBe(404);
    expect((await api.call("POST", `/carts/${body.id}/items`, { sku: "NOPE", qty: 1 })).status).toBe(404);
    expect((await api.call("POST", `/carts/not-a-uuid/items`, { sku: "NOPE", qty: 1 })).status).toBe(400);
    expect((await api.call("POST", `/carts/${body.id}/items`, { sku: "NOPE", qty: 0 })).status).toBe(400);
  });

  it("refuses illegal transitions with a 409 that names the edge", async () => {
    await product("MUG", 5);
    const id = (await api.call("POST", `/carts/${await cartWith(["MUG", 1])}/checkout`)).body.id;
    const skipPay = await api.call("POST", `/orders/${id}/fulfil`);
    expect(skipPay.status).toBe(409);
    expect(skipPay.body).toMatchObject({ error: "illegal_transition", from: "reserved", event: "fulfil" });
    await api.call("POST", `/orders/${id}/pay`);
    expect((await api.call("POST", `/orders/${id}/pay`)).status).toBe(409);
    expect((await api.call("POST", `/orders/${id}/cancel`)).status).toBe(409);
    expect((await api.call("GET", `/orders/${id}`)).body.status).toBe("paid");
    expect((await api.call("POST", `/orders/${randomUUID()}/pay`)).status).toBe(404);
  });

  it("will not take payment after the hold ran out, and the sweeper then frees the stock", async () => {
    await product("MUG", 3);
    const id = (await api.call("POST", `/carts/${await cartWith(["MUG", 3])}/checkout`)).body.id;
    await db.query("UPDATE orders SET reserve_expires_at = now() - interval '1 second' WHERE id = $1", [id]);

    const late = await api.call("POST", `/orders/${id}/pay`);
    expect(late.status).toBe(409);
    expect(late.body.error).toBe("reservation_expired");

    expect(await api.app.get(ExpiryWorker).runOnce()).toBe(1);
    expect((await api.call("GET", `/orders/${id}`)).body.status).toBe("expired");
    expect(await onHand("MUG")).toBe(3);
    // Someone else can now buy it.
    expect((await api.call("POST", `/carts/${await cartWith(["MUG", 3])}/checkout`)).status).toBe(201);
  });

  it("sells exactly the stock when 30 carts check out at once for 10 units", async () => {
    await product("HOT", 10);
    const carts = await Promise.all(Array.from({ length: 30 }, () => cartWith(["HOT", 1])));
    const results = await Promise.all(carts.map((c) => api.call("POST", `/carts/${c}/checkout`)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(10);
    expect(results.filter((r) => r.status === 409 && r.body.error === "insufficient_stock")).toHaveLength(20);
    expect(await onHand("HOT")).toBe(0);
    const held = await db.query("SELECT COALESCE(sum(qty), 0)::int AS n FROM reservations WHERE status = 'held'");
    expect(held.rows[0].n).toBe(10);
  });
});
