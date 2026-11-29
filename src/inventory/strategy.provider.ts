import type { Provider } from "@nestjs/common";
import { CONFIG, type Config } from "../config.ts";
import { Db } from "../db.ts";
import { OptimisticStrategy, PessimisticStrategy, type ReserveStrategy } from "./strategies.ts";

export const RESERVE_STRATEGY = Symbol("RESERVE_STRATEGY");

/** The strategy the API reserves stock with, chosen by LOCK_STRATEGY at startup. */
export const reserveStrategyProvider: Provider = {
  provide: RESERVE_STRATEGY,
  inject: [CONFIG, Db],
  useFactory: (cfg: Config, db: Db): ReserveStrategy =>
    cfg.lockStrategy === "optimistic"
      ? new OptimisticStrategy(db.pool, { maxRetries: cfg.optimisticMaxRetries })
      : new PessimisticStrategy(db.pool),
};
