import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { CONFIG, type Config } from "../config.ts";
import { Db } from "../db.ts";
import { sweepExpired } from "./expiry.ts";

@Injectable()
export class ExpiryWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<unknown> = Promise.resolve();
  private readonly log = new Logger(ExpiryWorker.name);
  private db: Db;
  private cfg: Config;

  constructor(@Inject(Db) db: Db, @Inject(CONFIG) cfg: Config) {
    this.db = db;
    this.cfg = cfg;
  }

  runOnce(): Promise<number> {
    return sweepExpired(this.db.pool);
  }

  onApplicationBootstrap(): void {
    if (!this.cfg.workers) return;
    this.timer = setInterval(() => {
      this.running = this.runOnce()
        .then((n) => {
          if (n > 0) this.log.log(`expired ${n} reservation(s)`);
        })
        .catch((err: unknown) => this.log.error(`expiry sweep failed: ${String(err)}`));
    }, this.cfg.expirySweepMs);
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }
}
