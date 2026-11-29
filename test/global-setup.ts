import { Redis } from "ioredis";
import pg from "pg";

/** Fail in one line when Postgres or Redis is missing, instead of a wall of timeouts. */
export default async function setup(): Promise<void> {
  const dbUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:55443/checkout_guard";
  const client = new pg.Client({ connectionString: dbUrl });
  try {
    await client.connect();
    await client.query("select 1");
  } catch {
    throw new Error("Postgres is not reachable. Run `docker compose -p checkout-guard up -d --wait`, or set DATABASE_URL.");
  } finally {
    await client.end().catch(() => undefined);
  }

  const redisUrl = process.env.REDIS_URL ?? "redis://localhost:56443";
  const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
  try {
    await redis.connect();
    await redis.ping();
  } catch {
    throw new Error("Redis is not reachable. Run `docker compose -p checkout-guard up -d --wait`, or set REDIS_URL.");
  } finally {
    redis.disconnect();
  }
}
