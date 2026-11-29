import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import type { Pool } from "pg";
import { AppModule } from "../src/app.module.ts";
import { Db } from "../src/db.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { makePool } from "../src/db.ts";
import { migrate } from "../src/schema.ts";

export function testConfig(over: Partial<Config> = {}): Config {
  return { ...loadConfig({}), workers: false, ...over, ...fromEnv() };
}

function fromEnv(): Partial<Config> {
  const out: Partial<Config> = {};
  if (process.env.DATABASE_URL) out.databaseUrl = process.env.DATABASE_URL;
  if (process.env.REDIS_URL) out.redisUrl = process.env.REDIS_URL;
  return out;
}

export async function freshPool(max = 10): Promise<Pool> {
  const pool = makePool(testConfig().databaseUrl, max);
  await migrate(pool);
  await resetDb(pool);
  return pool;
}

/** Every suite starts from empty tables. Test files run one after another, never together. */
export async function resetDb(pool: Pool): Promise<void> {
  await pool.query(
    `TRUNCATE webhook_deliveries, webhook_endpoints, idempotency_keys, order_events, reservations,
              order_items, orders, cart_items, carts, products RESTART IDENTITY CASCADE`,
  );
}

export async function addProduct(pool: Pool, sku: string, onHand: number, priceCents = 1000): Promise<void> {
  await pool.query("INSERT INTO products (sku, name, price_cents, on_hand) VALUES ($1, $1, $2, $3)", [sku, priceCents, onHand]);
}

/** A pending order straight in SQL, for tests that start below the HTTP layer. */
export async function addPendingOrder(pool: Pool, lines: Array<{ sku: string; qty: number }> = []): Promise<string> {
  const { randomUUID } = await import("node:crypto");
  const id = randomUUID();
  await pool.query("INSERT INTO orders (id, status, total_cents) VALUES ($1, 'pending', 0)", [id]);
  for (const l of lines) {
    await pool.query("INSERT INTO order_items (order_id, sku, qty, price_cents) VALUES ($1, $2, $3, 1000)", [id, l.sku, l.qty]);
  }
  return id;
}

export const inOneHour = (): Date => new Date(Date.now() + 3600_000);

export async function stockOf(pool: Pool, sku: string): Promise<{ on_hand: number; version: number }> {
  const { rows } = await pool.query("SELECT on_hand, version FROM products WHERE sku = $1", [sku]);
  return rows[0];
}

// Response bodies are checked field by field in the tests, so they stay loosely typed.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export interface Api {
  app: INestApplication;
  base: string;
  close: () => Promise<void>;
  /** Send a request. Mutating requests get a fresh Idempotency-Key unless one is given. */
  call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: Json; headers: Headers }>;
}

export async function startApi(over: Partial<Config> = {}): Promise<Api> {
  const { randomUUID } = await import("node:crypto");
  const cfg = testConfig(over);
  const app = await NestFactory.create(AppModule.register(cfg), { logger: false });
  await app.get(Db).migrate();
  await resetDb(app.get(Db).pool);
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl();
  return {
    app,
    base,
    close: () => app.close(),
    call: async (method, path, body, headers = {}) => {
      const h: Record<string, string> = { ...headers };
      if (body !== undefined) h["content-type"] = "application/json";
      if (method !== "GET" && !("idempotency-key" in h)) h["idempotency-key"] = randomUUID();
      const res = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : undefined, headers: res.headers };
    },
  };
}
