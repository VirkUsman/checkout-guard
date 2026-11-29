import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { CONFIG, type Config } from "../config.ts";
import { Db } from "../db.ts";
import { deliverDue, type DeliveryOptions, type DeliverySummary } from "./delivery.ts";

@Injectable()
export class WebhookWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<unknown> = Promise.resolve();
  private readonly log = new Logger(WebhookWorker.name);
  private db: Db;
  private cfg: Config;
  readonly options: DeliveryOptions;

  constructor(@Inject(Db) db: Db, @Inject(CONFIG) cfg: Config) {
    this.db = db;
    this.cfg = cfg;
    this.options = {
      maxAttempts: cfg.webhookMaxAttempts,
      backoff: { baseMs: cfg.webhookBackoffBaseMs, capMs: cfg.webhookBackoffCapMs },
      timeoutMs: cfg.webhookTimeoutMs,
    };
  }

  runOnce(): Promise<DeliverySummary> {
    return deliverDue(this.db.pool, this.options);
  }

  onApplicationBootstrap(): void {
    if (!this.cfg.workers) return;
    this.timer = setInterval(() => {
      this.running = this.runOnce()
        .then((s) => {
          if (s.claimed > 0) this.log.log(`webhooks: ${s.delivered} delivered, ${s.retried} to retry, ${s.dead} dead`);
        })
        .catch((err: unknown) => this.log.error(`webhook run failed: ${String(err)}`));
    }, this.cfg.webhookPollMs);
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }
}
