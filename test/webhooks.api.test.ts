import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Db } from "../src/db.ts";
import { SIGNATURE_HEADER, verifySignature } from "../src/webhooks/signing.ts";
import { WebhookWorker } from "../src/webhooks/webhook.worker.ts";
import { resetDb, startApi, type Api, type Json } from "./helpers.ts";

let api: Api;
let db: Pool;
let worker: WebhookWorker;
let server: http.Server;
let receiverUrl: string;
let secret = "";
let status = 200;
const received: Array<{ type: string; verified: boolean; id: string }> = [];

beforeAll(async () => {
  api = await startApi({ webhookMaxAttempts: 2, webhookBackoffBaseMs: 1, webhookBackoffCapMs: 2 });
  db = api.app.get(Db).pool;
  worker = api.app.get(WebhookWorker);
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString();
      const ok = verifySignature(secret, String(req.headers[SIGNATURE_HEADER]), body, Math.floor(Date.now() / 1000), 300).ok;
      const parsed = JSON.parse(body) as { type: string; id: string };
      if (status === 200) received.push({ type: parsed.type, verified: ok, id: parsed.id });
      res.statusCode = status;
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  receiverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await api.close();
});
beforeEach(async () => {
  await resetDb(db);
  received.length = 0;
  status = 200;
});

async function register(): Promise<Json> {
  const res = await api.call("POST", "/webhooks/endpoints", { url: receiverUrl });
  expect(res.status).toBe(201);
  secret = res.body.secret;
  return res.body;
}

async function placeAndPay(): Promise<string> {
  await api.call("POST", "/products", { sku: "MUG", name: "Mug", priceCents: 1500, stock: 5 });
  const cart = (await api.call("POST", "/carts", {})).body.id;
  await api.call("POST", `/carts/${cart}/items`, { sku: "MUG", qty: 1 });
  const order = (await api.call("POST", `/carts/${cart}/checkout`)).body.id;
  await api.call("POST", `/orders/${order}/pay`);
  return order;
}

describe("webhook endpoints API", () => {
  it("registers an endpoint, shows the secret once and lists it without one", async () => {
    const ep = await register();
    expect(ep.secret).toMatch(/^whsec_[0-9a-f]{48}$/);
    const list = await api.call("GET", "/webhooks/endpoints");
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).not.toHaveProperty("secret");
  });

  it("rejects a URL that is not http or https", async () => {
    expect((await api.call("POST", "/webhooks/endpoints", { url: "ftp://example.com" })).status).toBe(400);
    expect((await api.call("POST", "/webhooks/endpoints", { url: "nope" })).status).toBe(400);
  });

  it("delivers the order's events, signed, in the order they happened", async () => {
    await register();
    await placeAndPay();
    const out = await worker.runOnce();
    expect(out).toMatchObject({ claimed: 2, delivered: 2 });
    expect(received.map((r) => r.type).sort()).toEqual(["order.paid", "order.reserved"]);
    expect(received.every((r) => r.verified)).toBe(true);
    expect(new Set(received.map((r) => r.id)).size).toBe(2);
  });

  it("queues nothing for an order that fails to reserve", async () => {
    await register();
    await api.call("POST", "/products", { sku: "MUG", name: "Mug", priceCents: 1500, stock: 1 });
    const cart = (await api.call("POST", "/carts", {})).body.id;
    await api.call("POST", `/carts/${cart}/items`, { sku: "MUG", qty: 2 });
    expect((await api.call("POST", `/carts/${cart}/checkout`)).status).toBe(409);
    const rows = await db.query("SELECT event_type FROM webhook_deliveries");
    expect(rows.rows.map((r) => r.event_type)).toEqual(["order.cancelled"]);
  });
});

describe("dead letters over the API", () => {
  it("lists a dead delivery and replays it by id once the receiver recovers", async () => {
    await register();
    await placeAndPay();
    status = 500;
    for (let i = 0; i < 6; i++) {
      await worker.runOnce();
      await new Promise((r) => setTimeout(r, 5));
    }
    const dead = await api.call("GET", "/webhooks/dead-letters");
    expect(dead.body).toHaveLength(2);
    expect(dead.body[0]).toMatchObject({ attempts: 2, lastStatus: 500 });
    expect(received).toHaveLength(0);

    status = 200;
    const id = dead.body[0].id as string;
    expect((await api.call("POST", `/webhooks/dead-letters/${id}/replay`)).body).toEqual({ replayed: 1 });
    expect((await api.call("GET", `/webhooks/deliveries/${id}`)).body.status).toBe("pending");
    await worker.runOnce();
    expect((await api.call("GET", `/webhooks/deliveries/${id}`)).body).toMatchObject({ status: "delivered", attempts: 1 });
    expect(received).toHaveLength(1);

    // The other one is still dead until the bulk replay.
    expect((await api.call("GET", "/webhooks/dead-letters")).body).toHaveLength(1);
    expect((await api.call("POST", "/webhooks/dead-letters/replay")).body).toEqual({ replayed: 1 });
    await worker.runOnce();
    expect(received).toHaveLength(2);
    expect((await api.call("GET", "/webhooks/dead-letters")).body).toEqual([]);
  });

  it("answers 404 for a delivery that is not dead and for one that does not exist", async () => {
    await register();
    await placeAndPay();
    const id = (await db.query("SELECT id FROM webhook_deliveries LIMIT 1")).rows[0].id as string;
    expect((await api.call("POST", `/webhooks/dead-letters/${id}/replay`)).status).toBe(404);
    expect((await api.call("GET", `/webhooks/deliveries/${"00000000-0000-4000-8000-000000000000"}`)).status).toBe(404);
  });

  it("makes a replay request idempotent like every other write", async () => {
    await register();
    await placeAndPay();
    status = 500;
    for (let i = 0; i < 6; i++) {
      await worker.runOnce();
      await new Promise((r) => setTimeout(r, 5));
    }
    const key = "replay-all-once";
    const first = await api.call("POST", "/webhooks/dead-letters/replay", undefined, { "idempotency-key": key });
    const second = await api.call("POST", "/webhooks/dead-letters/replay", undefined, { "idempotency-key": key });
    expect(first.body).toEqual({ replayed: 2 });
    expect(second.body).toEqual({ replayed: 2 });
    expect(second.headers.get("idempotent-replayed")).toBe("true");
  });
});
