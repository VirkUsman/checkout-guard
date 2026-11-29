import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";

export interface OrderEventData {
  orderId: string;
  status: string;
  previousStatus: string;
  totalCents: number;
}

/**
 * Called inside the same transaction as the status change, so an order never
 * changes state without its webhook being queued, and a rolled-back change
 * queues nothing. One delivery row per registered endpoint.
 */
export async function enqueueOrderEvent(client: PoolClient, data: OrderEventData): Promise<number> {
  const payload = {
    id: randomUUID(),
    type: `order.${data.status}`,
    createdAt: new Date().toISOString(),
    data,
  };
  const res = await client.query(
    `INSERT INTO webhook_deliveries (id, endpoint_id, event_type, payload)
     SELECT gen_random_uuid(), id, $1, $2::jsonb FROM webhook_endpoints`,
    [payload.type, JSON.stringify(payload)],
  );
  return res.rowCount ?? 0;
}
