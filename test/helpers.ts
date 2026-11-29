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
