import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deliverDue, listDeadLetters, replayDead, type DeliveryOptions } from "../src/webhooks/delivery.ts";
import { SIGNATURE_HEADER, verifySignature } from "../src/webhooks/signing.ts";
import { freshPool, resetDb } from "./helpers.ts";

const SECRET = "whsec_receiver";
let pool: Pool;

interface Hit {
  id: string;
  attempt: number;
  body: string;
  signature: string;
  verified: boolean;
  receivedAt: number;
}

type Answer = (hit: Hit, n: number) => number | "hang";

/** A receiver that checks the signature the way a customer would, and answers from a script. */
function startReceiver(first: Answer) {
  const hits: Hit[] = [];
  let current = first;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString();
      const signature = String(req.headers[SIGNATURE_HEADER]);
      const hit: Hit = {
        id: String(req.headers["x-checkout-delivery"]),
        attempt: Number(req.headers["x-checkout-attempt"]),
        body,
        signature,
        verified: verifySignature(SECRET, signature, body, Math.floor(Date.now() / 1000), 300).ok,
        receivedAt: Date.now(),
      };
      hits.push(hit);
      const code = current(hit, hits.length);
      if (code === "hang") return; // never answers, so the sender's timeout fires
      res.statusCode = code;
      res.end("ok");
    });
  });
  return new Promise<{ url: string; hits: Hit[]; close: () => Promise<void>; setAnswer: (f: Answer) => void }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        url: `http://127.0.0.1:${port}/hook`,
        hits,
        setAnswer: (f) => (current = f),
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections();
            server.close(() => r());
          }),
      });
    });
  });
}

const opts: DeliveryOptions = { maxAttempts: 3, backoff: { baseMs: 1, capMs: 4 }, timeoutMs: 300 };

async function endpoint(url: string): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO webhook_endpoints (id, url, secret) VALUES ($1, $2, $3)", [id, url, SECRET]);
  return id;
}

async function queue(endpointId: string, n = 1): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = randomUUID();
    const payload = { id: randomUUID(), type: "order.paid", data: { n: i } };
    await pool.query("INSERT INTO webhook_deliveries (id, endpoint_id, event_type, payload) VALUES ($1, $2, 'order.paid', $3)", [
      id,
      endpointId,
      JSON.stringify(payload),
    ]);
    ids.push(id);
  }
  return ids;
}

async function row(id: string) {
  const { rows } = await pool.query("SELECT status, attempts, last_status, last_error FROM webhook_deliveries WHERE id = $1", [id]);
  return rows[0] as { status: string; attempts: number; last_status: number | null; last_error: string | null };
}

/** Run the worker until nothing is pending, with a ceiling so a bug cannot hang the suite. */
async function drain(): Promise<void> {
  for (let i = 0; i < 60; i++) {
    await deliverDue(pool, opts);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM webhook_deliveries WHERE status = 'pending'");
    if (rows[0].n === 0) return;
    await new Promise((r) => setTimeout(r, 8));
  }
  throw new Error("deliveries still pending after 60 passes");
}

let receiver: Awaited<ReturnType<typeof startReceiver>>;

beforeAll(async () => {
  pool = await freshPool();
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetDb(pool);
});
afterEach(async () => {
  await receiver?.close();
});

describe("webhook delivery", () => {
  it("delivers once, signed, and the receiver can verify it", async () => {
    receiver = await startReceiver(() => 200);
    const ep = await endpoint(receiver.url);
    const [id] = await queue(ep);
    const summary = await deliverDue(pool, opts);
    expect(summary).toEqual({ claimed: 1, delivered: 1, retried: 0, dead: 0 });
    expect(receiver.hits).toHaveLength(1);
    expect(receiver.hits[0]).toMatchObject({ id, attempt: 1, verified: true });
    expect(await row(id as string)).toMatchObject({ status: "delivered", attempts: 1, last_status: 200 });
    // Delivered means done: a second pass sends nothing.
    expect((await deliverDue(pool, opts)).claimed).toBe(0);
  });

  it("rejects the same bytes under the wrong secret", async () => {
    receiver = await startReceiver(() => 200);
    await queue(await endpoint(receiver.url));
    await deliverDue(pool, opts);
    const hit = receiver.hits[0] as Hit;
    expect(verifySignature("not-the-secret", hit.signature, hit.body, Math.floor(Date.now() / 1000), 300).ok).toBe(false);
    // And the same request replayed outside the window is stale.
    expect(verifySignature(SECRET, hit.signature, hit.body, Math.floor(Date.now() / 1000) + 400, 300)).toEqual({
      ok: false,
      reason: "stale",
    });
  });

  it("retries a 500 and succeeds on the third try", async () => {
    receiver = await startReceiver((_h, n) => (n < 3 ? 500 : 200));
    const [id] = await queue(await endpoint(receiver.url));
    await drain();
    expect(receiver.hits.map((h) => h.attempt)).toEqual([1, 2, 3]);
    expect(await row(id as string)).toMatchObject({ status: "delivered", attempts: 3, last_status: 200 });
  });

  it("signs every attempt afresh", async () => {
    receiver = await startReceiver((_h, n) => (n < 2 ? 503 : 200));
    await queue(await endpoint(receiver.url));
    await drain();
    const [a, b] = receiver.hits as [Hit, Hit];
    expect(a.body).toBe(b.body);
    expect(a.verified && b.verified).toBe(true);
  });

  it("waits out the backoff before the next attempt", async () => {
    receiver = await startReceiver(() => 500);
    const [id] = await queue(await endpoint(receiver.url));
    const slow: DeliveryOptions = { ...opts, backoff: { baseMs: 60_000, capMs: 60_000 } };
    expect(await deliverDue(pool, slow)).toMatchObject({ retried: 1 });
    expect((await deliverDue(pool, slow)).claimed).toBe(0);
    expect(receiver.hits).toHaveLength(1);
    const { rows } = await pool.query("SELECT next_attempt_at > now() + interval '25 seconds' AS later FROM webhook_deliveries WHERE id = $1", [id]);
    expect(rows[0].later).toBe(true);
  });

  it("moves to the dead-letter queue after the last attempt", async () => {
    receiver = await startReceiver(() => 500);
    const [id] = await queue(await endpoint(receiver.url));
    for (let i = 0; i < 20 && (await row(id as string)).status === "pending"; i++) {
      await deliverDue(pool, opts);
      await new Promise((r) => setTimeout(r, 8));
    }
    expect(receiver.hits).toHaveLength(3);
    expect(await row(id as string)).toMatchObject({ status: "dead", attempts: 3, last_status: 500 });
    const dead = await listDeadLetters(pool);
    expect(dead.map((d) => d.id)).toEqual([id]);
    // Dead is not retried again.
    expect((await deliverDue(pool, opts)).claimed).toBe(0);
  });

  it("counts a timeout and a refused connection as failures", async () => {
    receiver = await startReceiver(() => "hang");
    const [slow] = await queue(await endpoint(receiver.url));
    await deliverDue(pool, { ...opts, timeoutMs: 100 });
    expect((await row(slow as string)).last_error).toMatch(/timed out/);

    const closed = await endpoint("http://127.0.0.1:1/nope");
    const [gone] = await queue(closed);
    await deliverDue(pool, opts);
    expect((await row(gone as string)).last_error).toMatch(/fetch failed|ECONNREFUSED/i);
  });

  it("does not follow a redirect", async () => {
    receiver = await startReceiver(() => 302);
    const [id] = await queue(await endpoint(receiver.url));
    await deliverDue(pool, opts);
    expect(await row(id as string)).toMatchObject({ status: "pending", last_status: 302 });
  });
});

describe("replay", () => {
  it("replays a dead delivery once the receiver is back", async () => {
    receiver = await startReceiver(() => 500);
    const [id] = await queue(await endpoint(receiver.url));
    for (let i = 0; i < 20 && (await row(id as string)).status !== "dead"; i++) {
      await deliverDue(pool, opts);
      await new Promise((r) => setTimeout(r, 8));
    }
    expect((await row(id as string)).status).toBe("dead");

    receiver.setAnswer(() => 200);
    expect(await replayDead(pool, [id as string])).toBe(1);
    expect(await row(id as string)).toMatchObject({ status: "pending", attempts: 0 });
    await drain();
    expect(await row(id as string)).toMatchObject({ status: "delivered", attempts: 1 });
    expect(receiver.hits.at(-1)?.verified).toBe(true);
  });

  it("replays only dead rows, and all of them when no ids are given", async () => {
    receiver = await startReceiver(() => 200);
    const ep = await endpoint(receiver.url);
    const [delivered, a, b] = (await queue(ep, 3)) as [string, string, string];
    await pool.query("UPDATE webhook_deliveries SET status = 'delivered' WHERE id = $1", [delivered]);
    await pool.query("UPDATE webhook_deliveries SET status = 'dead', dead_at = now() WHERE id = ANY($1)", [[a, b]]);
    expect(await replayDead(pool, [delivered])).toBe(0);
    expect(await replayDead(pool)).toBe(2);
    expect((await row(delivered)).status).toBe("delivered");
  });
});

describe("claiming", () => {
  it("never hands the same delivery to two workers", async () => {
    receiver = await startReceiver(() => 200);
    const ids = await queue(await endpoint(receiver.url), 60);
    const small: DeliveryOptions = { ...opts, batch: 7 };
    const runs = await Promise.all(Array.from({ length: 6 }, async () => {
      let delivered = 0;
      for (let i = 0; i < 12; i++) delivered += (await deliverDue(pool, small)).delivered;
      return delivered;
    }));
    expect(runs.reduce((a, b) => a + b, 0)).toBe(60);
    const seen = receiver.hits.map((h) => h.id);
    expect(new Set(seen).size).toBe(60);
    expect(seen).toHaveLength(60);
    expect(new Set(seen)).toEqual(new Set(ids));
  });

  it("skips a delivery under a live lease and picks it up once the lease has run out", async () => {
    receiver = await startReceiver(() => 200);
    const [id] = await queue(await endpoint(receiver.url));
    await pool.query("UPDATE webhook_deliveries SET locked_until = now() + interval '1 minute' WHERE id = $1", [id]);
    expect((await deliverDue(pool, opts)).claimed).toBe(0);
    await pool.query("UPDATE webhook_deliveries SET locked_until = now() - interval '1 second' WHERE id = $1", [id]);
    expect(await deliverDue(pool, opts)).toMatchObject({ claimed: 1, delivered: 1 });
  });
});
