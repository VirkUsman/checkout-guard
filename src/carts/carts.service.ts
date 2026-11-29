import { randomUUID } from "node:crypto";
import { ConflictException, Inject, Injectable, UnprocessableEntityException } from "@nestjs/common";
import { CONFIG, type Config } from "../config.ts";
import { Db } from "../db.ts";
import { ContentionError, InsufficientStockError, NotFoundError } from "../errors.ts";
import { RESERVE_STRATEGY } from "../inventory/strategy.provider.ts";
import type { ReserveStrategy } from "../inventory/strategies.ts";
import { applyEvent } from "../orders/transitions.ts";
import { OrdersService } from "../orders/orders.service.ts";

interface CartItemRow {
  sku: string;
  qty: number;
  price_cents: number;
}

@Injectable()
export class CartsService {
  private db: Db;
  private cfg: Config;
  private strategy: ReserveStrategy;
  private orders: OrdersService;

  constructor(
    @Inject(Db) db: Db,
    @Inject(CONFIG) cfg: Config,
    @Inject(RESERVE_STRATEGY) strategy: ReserveStrategy,
    @Inject(OrdersService) orders: OrdersService,
  ) {
    this.db = db;
    this.cfg = cfg;
    this.strategy = strategy;
    this.orders = orders;
  }

  async create(): Promise<{ id: string }> {
    const id = randomUUID();
    await this.db.pool.query("INSERT INTO carts (id) VALUES ($1)", [id]);
    return { id };
  }

  async view(cartId: string) {
    const cart = await this.db.pool.query("SELECT id FROM carts WHERE id = $1", [cartId]);
    if (!cart.rows[0]) throw new NotFoundError(`cart ${cartId}`);
    const items = await this.db.pool.query<CartItemRow>(
      `SELECT ci.sku, ci.qty, p.price_cents FROM cart_items ci JOIN products p ON p.sku = ci.sku WHERE ci.cart_id = $1 ORDER BY ci.sku`,
      [cartId],
    );
    const live = await this.db.pool.query("SELECT id FROM orders WHERE cart_id = $1 AND status NOT IN ('cancelled', 'expired')", [cartId]);
    return {
      id: cartId,
      orderId: (live.rows[0]?.id as string | undefined) ?? null,
      items: items.rows.map((r) => ({ sku: r.sku, qty: r.qty, priceCents: r.price_cents })),
      totalCents: items.rows.reduce((sum, r) => sum + r.qty * r.price_cents, 0),
    };
  }

  private async assertOpen(cartId: string): Promise<void> {
    const cart = await this.view(cartId);
    if (cart.orderId) throw new ConflictException({ error: "cart_checked_out", message: `cart ${cartId} already has order ${cart.orderId}` });
  }

  async addItem(cartId: string, sku: string, qty: number) {
    await this.assertOpen(cartId);
    const p = await this.db.pool.query("SELECT 1 FROM products WHERE sku = $1", [sku]);
    if (!p.rows[0]) throw new NotFoundError(`product ${sku}`);
    await this.db.pool.query(
      `INSERT INTO cart_items (cart_id, sku, qty) VALUES ($1, $2, $3)
       ON CONFLICT (cart_id, sku) DO UPDATE SET qty = LEAST(cart_items.qty + EXCLUDED.qty, 1000)`,
      [cartId, sku, qty],
    );
    return this.view(cartId);
  }

  async removeItem(cartId: string, sku: string) {
    await this.assertOpen(cartId);
    const res = await this.db.pool.query("DELETE FROM cart_items WHERE cart_id = $1 AND sku = $2", [cartId, sku]);
    if (res.rowCount === 0) throw new NotFoundError(`${sku} in cart ${cartId}`);
    return this.view(cartId);
  }

  /**
   * Turn a cart into an order and hold its stock. The order row and its lines
   * are committed first, so the reservation (its own transaction, in whichever
   * locking strategy is configured) has an order to attach to. If the stock is
   * not there the order is cancelled, which is a legal pending -> cancelled edge,
   * and the buyer gets a 409 that names the sku.
   */
  async checkout(cartId: string) {
    const orderId = randomUUID();
    const lines = await this.db.tx(async (client) => {
      await client.query("SELECT 1 FROM carts WHERE id = $1 FOR UPDATE", [cartId]).then((r) => {
        if (!r.rows[0]) throw new NotFoundError(`cart ${cartId}`);
      });
      const items = await client.query<CartItemRow>(
        "SELECT ci.sku, ci.qty, p.price_cents FROM cart_items ci JOIN products p ON p.sku = ci.sku WHERE ci.cart_id = $1 ORDER BY ci.sku",
        [cartId],
      );
      if (items.rows.length === 0) throw new UnprocessableEntityException({ error: "empty_cart", message: "the cart has no items" });
      const total = items.rows.reduce((sum, r) => sum + r.qty * r.price_cents, 0);
      await client.query("INSERT INTO orders (id, cart_id, status, total_cents) VALUES ($1, $2, 'pending', $3)", [orderId, cartId, total]);
      for (const r of items.rows) {
        await client.query("INSERT INTO order_items (order_id, sku, qty, price_cents) VALUES ($1, $2, $3, $4)", [orderId, r.sku, r.qty, r.price_cents]);
      }
      return items.rows.map((r) => ({ sku: r.sku, qty: r.qty }));
    });

    const expiresAt = new Date(Date.now() + this.cfg.reservationTtlSeconds * 1000);
    try {
      const outcome = await this.strategy.reserve(orderId, lines, expiresAt);
      if (!outcome.ok) {
        await this.db.tx((client) => applyEvent(client, orderId, "cancel"));
        throw new InsufficientStockError(outcome.sku, orderId);
      }
    } catch (err) {
      if (err instanceof ContentionError) await this.db.tx((client) => applyEvent(client, orderId, "cancel"));
      throw err;
    }
    return this.orders.view(orderId);
  }
}
