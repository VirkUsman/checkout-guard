import { randomBytes, randomUUID } from "node:crypto";
import { Body, Controller, Get, HttpCode, Inject, Param, Post } from "@nestjs/common";
import { Db } from "../db.ts";
import { NotFoundError } from "../errors.ts";
import { asObject, httpUrl, uuid } from "../http/validate.ts";
import { listDeadLetters, replayDead } from "./delivery.ts";

@Controller("webhooks")
export class WebhooksController {
  private db: Db;

  constructor(@Inject(Db) db: Db) {
    this.db = db;
  }

  /** The secret is shown once, here. It is what the receiver verifies signatures with. */
  @Post("endpoints")
  @HttpCode(201)
  async register(@Body() body: unknown) {
    const url = httpUrl(asObject(body), "url");
    const id = randomUUID();
    const secret = `whsec_${randomBytes(24).toString("hex")}`;
    await this.db.pool.query("INSERT INTO webhook_endpoints (id, url, secret) VALUES ($1, $2, $3)", [id, url, secret]);
    return { id, url, secret };
  }

  @Get("endpoints")
  async endpoints() {
    const r = await this.db.pool.query("SELECT id, url, created_at FROM webhook_endpoints ORDER BY created_at");
    return r.rows.map((e) => ({ id: e.id, url: e.url, createdAt: e.created_at }));
  }

  @Get("deliveries/:id")
  async delivery(@Param("id") id: string) {
    const r = await this.db.pool.query(
      `SELECT id, endpoint_id, event_type, status, attempts, next_attempt_at, last_status, last_error, delivered_at, dead_at
         FROM webhook_deliveries WHERE id = $1`,
      [uuid(id, "delivery id")],
    );
    const d = r.rows[0];
    if (!d) throw new NotFoundError(`delivery ${id}`);
    return {
      id: d.id,
      endpointId: d.endpoint_id,
      event: d.event_type,
      status: d.status,
      attempts: d.attempts,
      nextAttemptAt: d.next_attempt_at,
      lastStatus: d.last_status,
      lastError: d.last_error,
      deliveredAt: d.delivered_at,
      deadAt: d.dead_at,
    };
  }

  @Get("dead-letters")
  async deadLetters() {
    const rows = await listDeadLetters(this.db.pool);
    return rows.map((d) => ({
      id: d.id,
      endpointId: d.endpoint_id,
      event: d.event_type,
      attempts: d.attempts,
      lastStatus: d.last_status,
      lastError: d.last_error,
      deadAt: d.dead_at,
    }));
  }

  @Post("dead-letters/replay")
  @HttpCode(200)
  async replayAll() {
    return { replayed: await replayDead(this.db.pool) };
  }

  @Post("dead-letters/:id/replay")
  @HttpCode(200)
  async replayOne(@Param("id") id: string) {
    const n = await replayDead(this.db.pool, [uuid(id, "delivery id")]);
    if (n === 0) throw new NotFoundError(`dead delivery ${id}`);
    return { replayed: n };
  }
}
