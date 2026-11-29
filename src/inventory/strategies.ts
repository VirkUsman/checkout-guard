import type { Pool, PoolClient } from "pg";
import { ContentionError } from "../errors.ts";
import { applyEvent } from "../orders/transitions.ts";
import { withTx } from "../pg.ts";

export interface Line {
  sku: string;
  qty: number;
}

export type ReserveOutcome =
  | { ok: true }
  | { ok: false; reason: "insufficient" | "unknown_sku"; sku: string };

export interface StrategyStats {
  /** Transactions started, including retries. */
  attempts: number;
  /** Optimistic only: attempts thrown away because the version had moved. */
  retries: number;
  /** Optimistic only: reservations that ran out of retries. */
  exhausted: number;
  /** Pessimistic only: time spent waiting for row locks, summed over calls. */
  lockWaitMs: number;
  /** Pessimistic only: calls where the lock took longer than 1 ms to arrive. */
  lockWaits: number;
}

export interface ReserveStrategy {
  readonly name: string;
  readonly stats: StrategyStats;
  /**
   * Take stock for every line, write the reservations and move the order to
   * reserved, all in one transaction. Returns an outcome for a business refusal
   * and throws for a system one (ContentionError, IllegalTransitionError).
   */
  reserve(orderId: string, lines: Line[], expiresAt: Date): Promise<ReserveOutcome>;
}

function emptyStats(): StrategyStats {
  return { attempts: 0, retries: 0, exhausted: 0, lockWaitMs: 0, lockWaits: 0 };
}

/** Merge repeated skus and sort, so every transaction touches rows in the same order. */
export function normalise(lines: Line[]): Line[] {
  const merged = new Map<string, number>();
  for (const l of lines) merged.set(l.sku, (merged.get(l.sku) ?? 0) + l.qty);
  return [...merged.entries()].map(([sku, qty]) => ({ sku, qty })).sort((a, b) => (a.sku < b.sku ? -1 : 1));
}

/** Thrown inside a transaction to roll it back and carry a refusal out. */
class Refused extends Error {
  outcome: ReserveOutcome;
  constructor(outcome: ReserveOutcome) {
    super("refused");
    this.outcome = outcome;
  }
}

class VersionConflict extends Error {
  constructor() {
    super("version conflict");
  }
}

interface StockRow {
  sku: string;
  on_hand: number;
  version: number;
}

function check(lines: Line[], rows: StockRow[]): void {
  const bySku = new Map(rows.map((r) => [r.sku, r]));
  for (const l of lines) {
    const row = bySku.get(l.sku);
    if (!row) throw new Refused({ ok: false, reason: "unknown_sku", sku: l.sku });
    if (row.on_hand < l.qty) throw new Refused({ ok: false, reason: "insufficient", sku: l.sku });
  }
}

async function writeReservations(client: PoolClient, orderId: string, lines: Line[]): Promise<void> {
  await client.query("INSERT INTO reservations (order_id, sku, qty) SELECT $1, sku, qty FROM unnest($2::text[], $3::int[]) AS v(sku, qty)", [
    orderId,
    lines.map((l) => l.sku),
    lines.map((l) => l.qty),
  ]);
}

abstract class Base implements ReserveStrategy {
  abstract readonly name: string;
  readonly stats: StrategyStats = emptyStats();
  protected pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  abstract reserve(orderId: string, lines: Line[], expiresAt: Date): Promise<ReserveOutcome>;
}

/**
 * SELECT ... FOR UPDATE. Buyers of the same sku queue on the row lock and each
 * one sees the stock the previous one left. Rows are locked in one statement in
 * sku order, which is what keeps two multi-line baskets from deadlocking.
 */
export class PessimisticStrategy extends Base {
  readonly name = "pessimistic";

  async reserve(orderId: string, lines: Line[], expiresAt: Date): Promise<ReserveOutcome> {
    const wanted = normalise(lines);
    this.stats.attempts++;
    try {
      await withTx(this.pool, async (client) => {
        // The order moves first: it locks the order row, refuses a non-pending order before any stock is
        // touched, and keeps the product row lock below as short as it can be (three statements to commit).
        await applyEvent(client, orderId, "reserve", { expiresAt });
        const t0 = performance.now();
        const res = await client.query<StockRow>(
          "SELECT sku, on_hand, version FROM products WHERE sku = ANY($1) ORDER BY sku FOR UPDATE",
          [wanted.map((l) => l.sku)],
        );
        const waited = performance.now() - t0;
        this.stats.lockWaitMs += waited;
        if (waited > 1) this.stats.lockWaits++;
        check(wanted, res.rows);
        // The rows are already ours, so one statement takes every line.
        await client.query(
          `UPDATE products p SET on_hand = p.on_hand - v.qty, version = p.version + 1
             FROM unnest($1::text[], $2::int[]) AS v(sku, qty) WHERE p.sku = v.sku`,
          [wanted.map((l) => l.sku), wanted.map((l) => l.qty)],
        );
        await writeReservations(client, orderId, wanted);
      });
      return { ok: true };
    } catch (err) {
      if (err instanceof Refused) return err.outcome;
      throw err;
    }
  }
}

export interface OptimisticOptions {
  maxRetries: number;
  /** Upper bound of the first backoff, in ms. Doubles each retry up to capMs. */
  baseBackoffMs?: number;
  capMs?: number;
}

/**
 * No lock on the read. Each UPDATE carries `WHERE version = <what I read>`, and
 * zero rows updated means someone else got there first, so the whole transaction
 * is rolled back and retried after a jittered pause.
 */
export class OptimisticStrategy extends Base {
  readonly name = "optimistic";
  private maxRetries: number;
  private base: number;
  private cap: number;

  constructor(pool: Pool, opts: OptimisticOptions) {
    super(pool);
    this.maxRetries = opts.maxRetries;
    this.base = opts.baseBackoffMs ?? 20;
    this.cap = opts.capMs ?? 500;
  }

  async reserve(orderId: string, lines: Line[], expiresAt: Date): Promise<ReserveOutcome> {
    const wanted = normalise(lines);
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      this.stats.attempts++;
      try {
        await withTx(this.pool, async (client) => {
          await applyEvent(client, orderId, "reserve", { expiresAt });
          const res = await client.query<StockRow>(
            "SELECT sku, on_hand, version FROM products WHERE sku = ANY($1) ORDER BY sku",
            [wanted.map((l) => l.sku)],
          );
          check(wanted, res.rows);
          const versions = new Map(res.rows.map((r) => [r.sku, r.version]));
          // One statement for every line. A row whose version moved is simply not matched, so a short
          // row count means somebody else got there first and the whole transaction is thrown away.
          const upd = await client.query(
            `UPDATE products p SET on_hand = p.on_hand - v.qty, version = p.version + 1
               FROM unnest($1::text[], $2::int[], $3::int[]) AS v(sku, qty, ver)
              WHERE p.sku = v.sku AND p.version = v.ver`,
            [wanted.map((l) => l.sku), wanted.map((l) => l.qty), wanted.map((l) => versions.get(l.sku))],
          );
          if (upd.rowCount !== wanted.length) throw new VersionConflict();
          await writeReservations(client, orderId, wanted);
        });
        return { ok: true };
      } catch (err) {
        if (err instanceof Refused) return err.outcome;
        // 40P01: two retried transactions took the same rows in opposite order. Same remedy as a lost version race.
        if (!(err instanceof VersionConflict) && (err as { code?: string }).code !== "40P01") throw err;
        this.stats.retries++;
        if (attempt === this.maxRetries) break;
        const ceiling = Math.min(this.cap, this.base * 2 ** attempt);
        await new Promise((r) => setTimeout(r, Math.random() * ceiling));
      }
    }
    this.stats.exhausted++;
    throw new ContentionError(this.maxRetries + 1);
  }
}

/**
 * Read, check, write the new absolute value, with no lock and no version. It is
 * wrong on purpose: two buyers read the same on_hand and both write on_hand - 1.
 * It exists so the oversell tests can show they would notice a broken strategy.
 * Never wired into the API.
 */
export class NaiveStrategy extends Base {
  readonly name = "naive";

  async reserve(orderId: string, lines: Line[], expiresAt: Date): Promise<ReserveOutcome> {
    const wanted = normalise(lines);
    this.stats.attempts++;
    try {
      await withTx(this.pool, async (client) => {
        await applyEvent(client, orderId, "reserve", { expiresAt });
        const res = await client.query<StockRow>("SELECT sku, on_hand, version FROM products WHERE sku = ANY($1) ORDER BY sku", [
          wanted.map((l) => l.sku),
        ]);
        check(wanted, res.rows);
        const seen = new Map(res.rows.map((r) => [r.sku, r.on_hand]));
        for (const l of wanted) {
          await client.query("UPDATE products SET on_hand = $2, version = version + 1 WHERE sku = $1", [
            l.sku,
            (seen.get(l.sku) as number) - l.qty,
          ]);
        }
        await writeReservations(client, orderId, wanted);
      });
      return { ok: true };
    } catch (err) {
      if (err instanceof Refused) return err.outcome;
      throw err;
    }
  }
}
