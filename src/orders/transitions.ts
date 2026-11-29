import type { PoolClient } from "pg";
import { NotFoundError, ReservationExpiredError } from "../errors.ts";
import { enqueueOrderEvent } from "../webhooks/outbox.ts";
import { nextStatus, type OrderEvent, type OrderStatus } from "./state-machine.ts";

export interface OrderRow {
  id: string;
  cart_id: string | null;
  status: OrderStatus;
  total_cents: number;
  reserve_expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
  /** Computed on the database clock, so the check does not depend on this process's clock. */
  lapsed?: boolean;
}

export async function lockOrder(client: PoolClient, orderId: string): Promise<OrderRow> {
  const res = await client.query<OrderRow>("SELECT *, (reserve_expires_at IS NOT NULL AND reserve_expires_at <= now()) AS lapsed FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
  const row = res.rows[0];
  if (!row) throw new NotFoundError(`order ${orderId}`);
  return row;
}

/** Put stock back for every reservation in `from`, in sku order so two sweeps cannot deadlock. */
async function returnStock(client: PoolClient, orderId: string, from: "held" | "committed", to: string): Promise<void> {
  const held = await client.query<{ sku: string; qty: number }>(
    "SELECT sku, qty FROM reservations WHERE order_id = $1 AND status = $2 ORDER BY sku FOR UPDATE",
    [orderId, from],
  );
  for (const r of held.rows) {
    await client.query("UPDATE products SET on_hand = on_hand + $2, version = version + 1 WHERE sku = $1", [r.sku, r.qty]);
  }
  await client.query("UPDATE reservations SET status = $3 WHERE order_id = $1 AND status = $2", [orderId, from, to]);
}

export interface EventOptions {
  /** Required for `reserve`: when the hold runs out. */
  expiresAt?: Date;
}

/**
 * The one way an order changes state. Locks the row, checks the edge in code
 * (a clean IllegalTransitionError for the API), does the stock side effect,
 * writes the new status (the trigger checks the edge again in the database) and
 * queues the webhook, all in the caller's transaction.
 */
export async function applyEvent(
  client: PoolClient,
  orderId: string,
  event: OrderEvent,
  opts: EventOptions = {},
): Promise<OrderRow> {
  const order = await lockOrder(client, orderId);
  const to = nextStatus(order.status, event);

  if (event === "pay" && order.lapsed) {
    throw new ReservationExpiredError(orderId);
  }

  if (event === "pay") {
    await client.query("UPDATE reservations SET status = 'committed' WHERE order_id = $1 AND status = 'held'", [orderId]);
  } else if (event === "cancel" && order.status === "reserved") {
    await returnStock(client, orderId, "held", "released");
  } else if (event === "expire") {
    await returnStock(client, orderId, "held", "expired");
  } else if (event === "refund" && order.status === "paid") {
    await returnStock(client, orderId, "committed", "returned");
  }

  const expiresAt = event === "reserve" ? (opts.expiresAt ?? null) : order.reserve_expires_at;
  const res = await client.query<OrderRow>(
    "UPDATE orders SET status = $2, reserve_expires_at = $3 WHERE id = $1 RETURNING *",
    [orderId, to, expiresAt],
  );
  const updated = res.rows[0] as OrderRow;
  await enqueueOrderEvent(client, {
    orderId,
    status: to,
    previousStatus: order.status,
    totalCents: updated.total_cents,
  });
  return updated;
}
