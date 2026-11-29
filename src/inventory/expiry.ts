import type { Pool } from "pg";
import { applyEvent } from "../orders/transitions.ts";
import { withTx } from "../pg.ts";

/**
 * Expire every reserved order whose hold has run out: stock goes back, the
 * order becomes expired and its webhook is queued, one transaction per batch.
 * SKIP LOCKED lets two sweepers (two API instances) share the work without
 * waiting on each other, and an order being paid at that moment is simply
 * skipped until the next sweep, or loses the race to the pay and stays paid.
 */
export async function sweepExpired(pool: Pool, batch = 50): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await withTx(pool, async (client) => {
      const due = await client.query<{ id: string }>(
        `SELECT id FROM orders
          WHERE status = 'reserved' AND reserve_expires_at <= now()
          ORDER BY reserve_expires_at
          LIMIT $1
          FOR UPDATE SKIP LOCKED`,
        [batch],
      );
      for (const row of due.rows) await applyEvent(client, row.id, "expire");
      return due.rows.length;
    });
    total += n;
    if (n < batch) return total;
  }
}
