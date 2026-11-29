import { Inject, Injectable, type OnApplicationShutdown } from "@nestjs/common";
import { Redis } from "ioredis";
import { CONFIG, type Config } from "./config.ts";

@Injectable()
export class RedisService implements OnApplicationShutdown {
  readonly client: Redis;

  constructor(@Inject(CONFIG) cfg: Config) {
    this.client = new Redis(cfg.redisUrl, { maxRetriesPerRequest: 2 });
  }

  async onApplicationShutdown(): Promise<void> {
    this.client.disconnect();
  }
}
