import { randomUUID } from "node:crypto";
import { Inject, Injectable, Logger, type NestMiddleware } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import { Db } from "../db.ts";
import { RedisService } from "../redis.ts";
import { requestHash } from "./canonical.ts";

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
const LOCK_TTL_MS = 30_000;
const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

interface Stored {
  request_hash: string;
  status_code: number;
  response_body: string;
}

/**
 * Every mutating request must carry an Idempotency-Key.
 *
 *  - First time: take a short Redis lock on the key, run the handler, and store
 *    status and body in Postgres BEFORE the response is written, so a client
 *    that saw an answer can always replay it.
 *  - Same key and same request again: the stored response, byte for byte, with
 *    Idempotent-Replayed: true. The handler does not run.
 *  - Same key, different request (method, path, query or body): 422.
 *  - Same key while the first is still running: 409, retry shortly.
 *
 * 5xx answers are not stored, so a failed attempt can be retried under the same key.
 */
@Injectable()
export class IdempotencyMiddleware implements NestMiddleware {
  private readonly log = new Logger(IdempotencyMiddleware.name);
  private db: Db;
  private redis: RedisService;

  constructor(@Inject(Db) db: Db, @Inject(RedisService) redis: RedisService) {
    this.db = db;
    this.redis = redis;
  }

  use(req: Request, res: Response, next: NextFunction): void {
    if (SAFE.has(req.method)) return next();
    this.guard(req, res, next).catch((err: unknown) => {
      this.log.error(`idempotency check failed: ${String(err)}`);
      if (!res.headersSent) res.status(500).json({ error: "idempotency_unavailable", message: "could not check the idempotency key" });
    });
  }

  private async guard(req: Request, res: Response, next: NextFunction): Promise<void> {
    const key = req.header("idempotency-key");
    if (!key || key.length > 255 || !/^[\x21-\x7e]+$/.test(key)) {
      res.status(400).json({ error: "idempotency_key_required", message: "send an Idempotency-Key header of 1 to 255 printable characters" });
      return;
    }
    const hash = requestHash(req.method, req.originalUrl, req.body);

    if (this.answerFromStore(res, await this.lookup(key), hash)) return;

    const token = randomUUID();
    const redisKey = `idem:${key}`;
    const got = await this.redis.client.set(redisKey, token, "PX", LOCK_TTL_MS, "NX");
    if (got !== "OK") {
      res.setHeader("Retry-After", "1");
      res.status(409).json({ error: "request_in_progress", message: "a request with this key is still running" });
      return;
    }
    const release = async (): Promise<void> => {
      await this.redis.client.eval(RELEASE, 1, redisKey, token).catch(() => undefined);
    };

    // The first request may have finished between our lookup and our lock.
    const again = await this.lookup(key);
    if (again) {
      await release();
      this.answerFromStore(res, again, hash);
      return;
    }

    const send = res.send.bind(res) as (body?: unknown) => Response;
    res.send = ((body?: unknown): Response => {
      res.send = send as Response["send"];
      const status = res.statusCode;
      const text = typeof body === "string" ? body : body === undefined ? "" : Buffer.isBuffer(body) ? body.toString() : JSON.stringify(body);
      const store = status < 500 ? this.store(key, hash, status, text) : Promise.resolve();
      store
        .then(
          () => send(body),
          (err: unknown) => {
            this.log.error(`could not store the response for key ${key}: ${String(err)}`);
            res.status(500);
            return send(JSON.stringify({ error: "idempotency_unavailable", message: "the response could not be recorded" }));
          },
        )
        .finally(release);
      return res;
    }) as Response["send"];
    next();
  }

  private async lookup(key: string): Promise<Stored | undefined> {
    const r = await this.db.pool.query<Stored>("SELECT request_hash, status_code, response_body FROM idempotency_keys WHERE key = $1", [key]);
    return r.rows[0];
  }

  private async store(key: string, hash: string, status: number, body: string): Promise<void> {
    await this.db.pool.query(
      "INSERT INTO idempotency_keys (key, request_hash, status_code, response_body) VALUES ($1, $2, $3, $4) ON CONFLICT (key) DO NOTHING",
      [key, hash, status, body],
    );
  }

  /** Returns true when it wrote a response. */
  private answerFromStore(res: Response, stored: Stored | undefined, hash: string): boolean {
    if (!stored) return false;
    if (stored.request_hash !== hash) {
      res.status(422).json({
        error: "idempotency_key_reuse",
        message: "this Idempotency-Key was already used for a different request",
      });
      return true;
    }
    res.status(stored.status_code).setHeader("Idempotent-Replayed", "true").type("application/json").send(stored.response_body);
    return true;
  }
}
