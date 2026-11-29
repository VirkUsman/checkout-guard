import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { Db } from "../src/db.ts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startApi, type Api } from "./helpers.ts";

let api: Api;
let db: Pool;

beforeAll(async () => {
  api = await startApi();
  db = api.app.get(Db).pool;
});
afterAll(async () => {
  await api.close();
});

const product = (sku: string, stock = 5) => ({ sku, name: `Product ${sku}`, priceCents: 1999, stock });
const rowCount = async (): Promise<number> => {
  const r = await db.query("SELECT count(*)::int AS n FROM products");
  return r.rows[0].n;
};

describe("Idempotency-Key", () => {
  it("is required on every mutating request", async () => {
    const res = await fetch(api.base + "/products", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(product("NOKEY")),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("idempotency_key_required");
  });

  it("is not needed on reads", async () => {
    expect((await fetch(api.base + "/health")).status).toBe(200);
  });

  it("replays the stored response and does not run the handler again", async () => {
    const key = randomUUID();
    const first = await api.call("POST", "/products", product("REPLAY"), { "idempotency-key": key });
    expect(first.status).toBe(201);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    const before = await rowCount();

    const second = await api.call("POST", "/products", product("REPLAY"), { "idempotency-key": key });
    expect(second.status).toBe(201);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(second.body).toEqual(first.body);
    expect(await rowCount()).toBe(before);
  });

  it("replays a stored client error too, instead of retrying it", async () => {
    const key = randomUUID();
    await api.call("POST", "/products", product("DUP"));
    const first = await api.call("POST", "/products", product("DUP"), { "idempotency-key": key });
    expect(first.status).toBe(409);
    const second = await api.call("POST", "/products", product("DUP"), { "idempotency-key": key });
    expect(second.status).toBe(409);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(second.body).toEqual(first.body);
  });

  it("treats a reordered body as the same request", async () => {
    const key = randomUUID();
    const a = await api.call("POST", "/products", { sku: "ORDER", name: "x", priceCents: 1, stock: 1 }, { "idempotency-key": key });
    const b = await api.call("POST", "/products", { stock: 1, priceCents: 1, name: "x", sku: "ORDER" }, { "idempotency-key": key });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.headers.get("idempotent-replayed")).toBe("true");
  });

  it("rejects the same key with a different body", async () => {
    const key = randomUUID();
    await api.call("POST", "/products", product("DIFF1"), { "idempotency-key": key });
    const res = await api.call("POST", "/products", product("DIFF2"), { "idempotency-key": key });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("idempotency_key_reuse");
    const missing = await api.call("GET", "/products/DIFF2");
    expect(missing.status).toBe(404);
  });

  it("rejects the same key on a different path", async () => {
    const key = randomUUID();
    await api.call("POST", "/products", product("PATH1"), { "idempotency-key": key });
    const res = await api.call("POST", "/carts", {}, { "idempotency-key": key });
    expect(res.status).toBe(422);
  });

  it("runs the handler once when the same key arrives ten times at once", async () => {
    const key = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 10 }, () => api.call("POST", "/products", product("RACE"), { "idempotency-key": key })),
    );
    const statuses = results.map((r) => r.status).sort();
    // One request ran. The rest either replayed its answer (201) or arrived while it was still running (409).
    expect(statuses.filter((s) => s === 201).length).toBeGreaterThanOrEqual(1);
    expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);
    const inProgress = results.filter((r) => r.status === 409);
    for (const r of inProgress) expect(r.body.error).toBe("request_in_progress");
    const row = await db.query("SELECT count(*)::int AS n FROM products WHERE sku = 'RACE'");
    expect(row.rows[0].n).toBe(1);

    // After the dust settles every retry gets the one stored answer.
    const late = await api.call("POST", "/products", product("RACE"), { "idempotency-key": key });
    expect(late.status).toBe(201);
    expect(late.headers.get("idempotent-replayed")).toBe("true");
  });

  it("does not store a 5xx, so the client can retry under the same key", async () => {
    const key = randomUUID();
    // A NUL byte is something Postgres refuses in text, and nothing maps it, so it surfaces as a 500.
    const body = { sku: "NUL", name: "bad\u0000name", priceCents: 1, stock: 1 };
    const first = await api.call("POST", "/products", body, { "idempotency-key": key });
    expect(first.status).toBe(500);
    const stored = await db.query("SELECT 1 FROM idempotency_keys WHERE key = $1", [key]);
    expect(stored.rowCount).toBe(0);
    const second = await api.call("POST", "/products", body, { "idempotency-key": key });
    expect(second.status).toBe(500);
    expect(second.headers.get("idempotent-replayed")).toBeNull();
    // The lock was released too: a good request under the same key is not stuck behind a 409.
    const fixed = await api.call("POST", "/products", { ...body, name: "fine" }, { "idempotency-key": key });
    expect(fixed.status).toBe(201);
  });

  it("validates the body", async () => {
    const res = await api.call("POST", "/products", { sku: "", name: "x", priceCents: -1, stock: 1 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("bad_request");
  });
});
