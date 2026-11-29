import type { Pool } from "pg";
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
