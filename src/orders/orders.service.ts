import { Inject, Injectable } from "@nestjs/common";
import { Db } from "../db.ts";
import { NotFoundError } from "../errors.ts";
import { applyEvent, type OrderRow } from "./transitions.ts";
import { eventsFrom, type OrderEvent } from "./state-machine.ts";

@Injectable()
export class OrdersService {
  private db: Db;

  constructor(@Inject(Db) db: Db) {
    this.db = db;
  }

  async view(orderId: string) {
    const o = await this.db.pool.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [orderId]);
    const order = o.rows[0];
    if (!order) throw new NotFoundError(`order ${orderId}`);
    const items = await this.db.pool.query(
      `SELECT i.sku, i.qty, i.price_cents, r.status AS reservation
         FROM order_items i LEFT JOIN reservations r ON r.order_id = i.order_id AND r.sku = i.sku
        WHERE i.order_id = $1 ORDER BY i.sku`,
      [orderId],
    );
    return {
      id: order.id,
      cartId: order.cart_id,
      status: order.status,
      totalCents: order.total_cents,
      reserveExpiresAt: order.reserve_expires_at,
      createdAt: order.created_at,
      allowedEvents: eventsFrom(order.status),
      items: items.rows.map((r) => ({ sku: r.sku, qty: r.qty, priceCents: r.price_cents, reservation: r.reservation })),
    };
  }

  async fire(orderId: string, event: OrderEvent) {
    await this.db.tx((client) => applyEvent(client, orderId, event));
    return this.view(orderId);
  }

  async history(orderId: string) {
    await this.view(orderId);
    const r = await this.db.pool.query("SELECT event, from_status, to_status, at FROM order_events WHERE order_id = $1 ORDER BY id", [orderId]);
    return r.rows.map((e) => ({ event: e.event, from: e.from_status, to: e.to_status, at: e.at }));
  }
}
