import { Controller, Get, Inject } from "@nestjs/common";
import { Db } from "./db.ts";
import { RedisService } from "./redis.ts";

@Controller("health")
export class HealthController {
  private db: Db;
  private redis: RedisService;

  constructor(@Inject(Db) db: Db, @Inject(RedisService) redis: RedisService) {
    this.db = db;
    this.redis = redis;
  }

  @Get()
  async check() {
    await this.db.pool.query("SELECT 1");
    await this.redis.client.ping();
    return { ok: true };
  }
}
