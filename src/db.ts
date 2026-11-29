import { Inject, Injectable, type OnApplicationShutdown } from "@nestjs/common";
import pg from "pg";
import { CONFIG, type Config } from "./config.ts";
import { makePool, withTx } from "./pg.ts";
import { migrate } from "./schema.ts";

export { makePool, withTx };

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
