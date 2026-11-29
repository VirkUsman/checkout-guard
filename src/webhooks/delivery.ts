import type { Pool } from "pg";
import { backoffMs, type BackoffOptions } from "./backoff.ts";
import { SIGNATURE_HEADER, sign } from "./signing.ts";

export interface DeliveryOptions {
  maxAttempts: number;
  backoff: BackoffOptions;
  timeoutMs: number;
  /** How long a claimed delivery stays invisible to other workers if this one dies mid-flight. */
  leaseMs?: number;
  batch?: number;
}

export interface DeliverySummary {
  claimed: number;
  delivered: number;
  retried: number;
  dead: number;
}

interface Claimed {
  id: string;
  endpoint_id: string;
  event_type: string;
  payload: unknown;
  attempts: number;
}

interface Endpoint {
  id: string;
  url: string;
  secret: string;
}

/**
 * Claim due deliveries with a lease (no transaction is held open during the
 * HTTP call), send each one signed with a fresh timestamp, then record the
 * result. A worker that dies after claiming leaves the lease to run out and the
 * delivery is picked up again, so delivery is at least once. Receivers dedupe on
 * the event id in the payload.
 */
export async function deliverDue(pool: Pool, opts: DeliveryOptions): Promise<DeliverySummary> {
  const summary: DeliverySummary = { claimed: 0, delivered: 0, retried: 0, dead: 0 };
  const claimed = await pool.query<Claimed>(
    `UPDATE webhook_deliveries SET locked_until = now() + ($2 * interval '1 millisecond')
      WHERE id IN (
        SELECT id FROM webhook_deliveries
         WHERE status = 'pending' AND next_attempt_at <= now() AND (locked_until IS NULL OR locked_until < now())
         ORDER BY next_attempt_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED)
      RETURNING id, endpoint_id, event_type, payload, attempts`,
    [opts.batch ?? 25, opts.leaseMs ?? 30_000],
  );
  summary.claimed = claimed.rows.length;
  if (claimed.rows.length === 0) return summary;

  const eps = await pool.query<Endpoint>("SELECT id, url, secret FROM webhook_endpoints WHERE id = ANY($1)", [
    [...new Set(claimed.rows.map((r) => r.endpoint_id))],
  ]);
  const byId = new Map(eps.rows.map((e) => [e.id, e]));

  await Promise.all(
    claimed.rows.map(async (d) => {
      const ep = byId.get(d.endpoint_id);
      const attempt = d.attempts + 1;
      const result = ep ? await send(ep, d, attempt, opts.timeoutMs) : { ok: false as const, error: "endpoint removed" };

      if (result.ok) {
        await pool.query(
          `UPDATE webhook_deliveries SET status = 'delivered', attempts = $2, delivered_at = now(),
                  locked_until = NULL, last_status = $3, last_error = NULL WHERE id = $1`,
          [d.id, attempt, result.status],
        );
        summary.delivered++;
      } else if (attempt >= opts.maxAttempts) {
        await pool.query(
          `UPDATE webhook_deliveries SET status = 'dead', attempts = $2, dead_at = now(),
                  locked_until = NULL, last_status = $3, last_error = $4 WHERE id = $1`,
          [d.id, attempt, result.status ?? null, result.error],
        );
        summary.dead++;
      } else {
        const delay = backoffMs(attempt, opts.backoff);
        await pool.query(
          `UPDATE webhook_deliveries SET attempts = $2, locked_until = NULL, last_status = $3, last_error = $4,
                  next_attempt_at = now() + ($5 * interval '1 millisecond') WHERE id = $1`,
          [d.id, attempt, result.status ?? null, result.error, delay],
        );
        summary.retried++;
      }
    }),
  );
  return summary;
}

type SendResult = { ok: true; status: number } | { ok: false; status?: number; error: string };

async function send(ep: Endpoint, d: Claimed, attempt: number, timeoutMs: number): Promise<SendResult> {
  const body = JSON.stringify(d.payload);
  const ts = Math.floor(Date.now() / 1000);
  try {
    const res = await fetch(ep.url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "content-type": "application/json",
        [SIGNATURE_HEADER]: sign(ep.secret, body, ts),
        "x-checkout-delivery": d.id,
        "x-checkout-event": d.event_type,
        "x-checkout-attempt": String(attempt),
      },
      body,
    });
    await res.body?.cancel().catch(() => undefined);
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status };
    return { ok: false, status: res.status, error: `receiver answered ${res.status}` };
  } catch (err) {
    const e = err as Error;
    return { ok: false, error: e.name === "TimeoutError" ? `timed out after ${timeoutMs} ms` : `${e.name}: ${e.message}` };
  }
}

export interface DeadLetter {
  id: string;
  endpoint_id: string;
  event_type: string;
  attempts: number;
  last_status: number | null;
  last_error: string | null;
  dead_at: Date;
}

export async function listDeadLetters(pool: Pool, limit = 100): Promise<DeadLetter[]> {
  const res = await pool.query<DeadLetter>(
    `SELECT id, endpoint_id, event_type, attempts, last_status, last_error, dead_at
       FROM webhook_deliveries WHERE status = 'dead' ORDER BY dead_at DESC LIMIT $1`,
    [limit],
  );
  return res.rows;
}

/** Put dead deliveries back in the queue with a clean attempt count. Returns how many moved. */
export async function replayDead(pool: Pool, ids?: string[]): Promise<number> {
  const res = await pool.query(
    `UPDATE webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = now(),
            locked_until = NULL, dead_at = NULL
      WHERE status = 'dead' AND ($1::uuid[] IS NULL OR id = ANY($1))`,
    [ids ?? null],
  );
  return res.rowCount ?? 0;
}
