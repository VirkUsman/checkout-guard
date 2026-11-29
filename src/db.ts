import { Inject, Injectable, type OnApplicationShutdown } from "@nestjs/common";
import pg from "pg";
import { CONFIG, type Config } from "./config.ts";
import { migrate } from "./schema.ts";

export function makePool(connectionString: string, max: number): pg.Pool {
  return new pg.Pool({ connectionString, max });
}

/** Run fn inside one transaction on one connection. Rolls back and rethrows on any error. */
export async function withTx<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

@Injectable()
export class Db implements OnApplicationShutdown {
  readonly pool: pg.Pool;

  constructor(@Inject(CONFIG) cfg: Config) {
    this.pool = makePool(cfg.databaseUrl, cfg.poolSize);
  }

  migrate(): Promise<void> {
    return migrate(this.pool);
  }

  tx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    return withTx(this.pool, fn);
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
