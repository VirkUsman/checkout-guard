import type { Pool } from "pg";
import { TRANSITIONS } from "./orders/state-machine.ts";

/**
 * The schema is one idempotent script, applied under an advisory lock so two
 * processes starting together do not race on CREATE.
 *
 * The part that matters most is the trigger on orders: the status column can
 * only move along a row of order_transitions, whatever wrote the UPDATE. The
 * application checks the same table first (state-machine.ts) to give a clean
 * 409, and the trigger is what is left when someone bypasses the application.
 */
const DDL = `
CREATE TABLE IF NOT EXISTS products (
  sku          text PRIMARY KEY,
  name         text NOT NULL,
  price_cents  integer NOT NULL CHECK (price_cents >= 0),
  on_hand      integer NOT NULL CHECK (on_hand >= 0),
  version      integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS carts (
  id          uuid PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cart_items (
  cart_id  uuid NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  sku      text NOT NULL REFERENCES products(sku),
  qty      integer NOT NULL CHECK (qty > 0),
  PRIMARY KEY (cart_id, sku)
);

CREATE TABLE IF NOT EXISTS order_transitions (
  from_status  text NOT NULL,
  event        text NOT NULL,
  to_status    text NOT NULL,
  PRIMARY KEY (from_status, event),
  UNIQUE (from_status, to_status)
);

CREATE TABLE IF NOT EXISTS orders (
  id                 uuid PRIMARY KEY,
  cart_id            uuid REFERENCES carts(id),
  status             text NOT NULL DEFAULT 'pending',
  total_cents        integer NOT NULL CHECK (total_cents >= 0),
  reserve_expires_at timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
-- A cart can have one live order. A cancelled or expired one frees it for another try.
CREATE UNIQUE INDEX IF NOT EXISTS orders_one_live_per_cart ON orders (cart_id) WHERE status NOT IN ('cancelled', 'expired');
CREATE INDEX IF NOT EXISTS orders_expiry_idx ON orders (reserve_expires_at) WHERE status = 'reserved';

CREATE TABLE IF NOT EXISTS order_items (
  order_id     uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  sku          text NOT NULL REFERENCES products(sku),
  qty          integer NOT NULL CHECK (qty > 0),
  price_cents  integer NOT NULL,
  PRIMARY KEY (order_id, sku)
);

CREATE TABLE IF NOT EXISTS reservations (
  order_id  uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  sku       text NOT NULL REFERENCES products(sku),
  qty       integer NOT NULL CHECK (qty > 0),
  status    text NOT NULL DEFAULT 'held'
            CHECK (status IN ('held', 'committed', 'released', 'expired', 'returned')),
  PRIMARY KEY (order_id, sku)
);

CREATE TABLE IF NOT EXISTS order_events (
  id           bigserial PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event        text NOT NULL,
  from_status  text,
  to_status    text NOT NULL,
  at           timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key            text PRIMARY KEY,
  request_hash   text NOT NULL,
  status_code    integer NOT NULL,
  response_body  text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id          uuid PRIMARY KEY,
  url         text NOT NULL,
  secret      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id               uuid PRIMARY KEY,
  endpoint_id      uuid NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  event_type       text NOT NULL,
  payload          jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'dead')),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  locked_until     timestamptz,
  last_status      integer,
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  delivered_at     timestamptz,
  dead_at          timestamptz
);
CREATE INDEX IF NOT EXISTS webhook_due_idx ON webhook_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS webhook_dead_idx ON webhook_deliveries (dead_at) WHERE status = 'dead';

CREATE OR REPLACE FUNCTION orders_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'an order must start as pending, not %', NEW.status USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT EXISTS (SELECT 1 FROM order_transitions t WHERE t.from_status = OLD.status AND t.to_status = NEW.status) THEN
      RAISE EXCEPTION 'illegal order transition % -> %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS orders_guard_trg ON orders;
CREATE TRIGGER orders_guard_trg BEFORE INSERT OR UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_guard();

CREATE OR REPLACE FUNCTION orders_audit() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO order_events (order_id, event, from_status, to_status) VALUES (NEW.id, 'create', NULL, NEW.status);
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO order_events (order_id, event, from_status, to_status)
      SELECT NEW.id, t.event, OLD.status, NEW.status FROM order_transitions t
       WHERE t.from_status = OLD.status AND t.to_status = NEW.status;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS orders_audit_trg ON orders;
CREATE TRIGGER orders_audit_trg AFTER INSERT OR UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_audit();
`;

export async function migrate(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(727274)");
    await client.query(DDL);
    for (const [from, event, to] of TRANSITIONS) {
      await client.query(
        "INSERT INTO order_transitions (from_status, event, to_status) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [from, event, to],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
