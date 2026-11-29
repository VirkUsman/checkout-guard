# checkout-guard

A NestJS checkout backend built around the parts of checkout that go wrong under load: a cart API that is safe to retry, stock that is held for a limited time and then given back, an order that can only move along legal edges (checked in code and again by Postgres), signed webhooks that survive a receiver being down, and a measured comparison of two ways to stop two buyers taking the last unit.

TypeScript, NestJS 12, Postgres 16, Redis 7, Vitest. Every number below was produced on one machine by the command printed next to it.

## What is in it

| Piece | Where | What it does |
|---|---|---|
| Idempotent cart API | `src/idempotency/`, `src/carts/` | Every write needs an `Idempotency-Key`. A replay returns the stored response, a changed request under the same key is refused with 422. |
| Reservations | `src/inventory/` | Checkout holds stock for `RESERVATION_TTL_SECONDS`. A sweeper expires holds and returns the stock. |
| Order state machine | `src/orders/`, `src/schema.ts` | Seven statuses, eight edges. The same edge list is a Postgres table and a trigger refuses any other change. |
| Webhooks | `src/webhooks/` | HMAC-SHA256 over `timestamp.body`, replay window, exponential backoff with jitter, dead-letter queue, replay endpoints. |
| Locking strategies | `src/inventory/strategies.ts` | `SELECT ... FOR UPDATE` against a version column with retry, behind one interface. |
| Race tests and benchmark | `test/oversell.test.ts`, `scripts/bench.ts` | Parallel buyers on low stock against real Postgres, then p95 and p99 reservation latency. |

## Run it

```bash
docker compose -p checkout-guard up -d --wait    # Postgres on 55443, Redis on 56443
npm ci
npm test                                          # needs the containers above
npm run build && npm start                        # API on :3000, migrates on boot
docker compose -p checkout-guard down -v
```

Settings are environment variables, all with defaults that match the compose file: `DATABASE_URL`, `REDIS_URL`, `PORT`, `POOL_SIZE`, `LOCK_STRATEGY` (`pessimistic` or `optimistic`), `OPTIMISTIC_MAX_RETRIES`, `RESERVATION_TTL_SECONDS`, `EXPIRY_SWEEP_MS`, `WEBHOOK_POLL_MS`, `WEBHOOK_TIMEOUT_MS`, `WEBHOOK_MAX_ATTEMPTS`, `WEBHOOK_BACKOFF_BASE_MS`, `WEBHOOK_BACKOFF_CAP_MS`, `WEBHOOK_TOLERANCE_SECONDS`, and `WORKERS=off` to stop the two background loops.

## API

Every `POST` and `DELETE` needs an `Idempotency-Key` header (1 to 255 printable characters). `GET` does not.

| Request | Result |
|---|---|
| `POST /products` `{sku, name, priceCents, stock}` | 201 |
| `GET /products/:sku` | stock and version |
| `POST /carts` | 201 `{id}` |
| `POST /carts/:id/items` `{sku, qty}` | 201, adds to an existing line |
| `DELETE /carts/:id/items/:sku` | the cart |
| `POST /carts/:id/checkout` | 201 order in `reserved`, or 409 `insufficient_stock` naming the sku |
| `POST /orders/:id/pay`, `/fulfil`, `/cancel`, `/refund` | the order, or 409 `illegal_transition` |
| `GET /orders/:id`, `GET /orders/:id/events` | the order with its lines and reservation status, and its audit trail |
| `POST /webhooks/endpoints` `{url}` | 201 with the signing secret, shown once |
| `GET /webhooks/dead-letters`, `POST /webhooks/dead-letters/:id/replay`, `POST /webhooks/dead-letters/replay` | list, replay one, replay all |

## Design decisions

### Idempotency

The middleware (`idempotency.middleware.ts`) hashes method, path with query, and the body with keys sorted at every depth. For a new key it takes a Redis lock (`SET NX PX 30000`), runs the handler, and writes status and body to the `idempotency_keys` table before the response goes out. A client that saw an answer can therefore always replay it.

- Same key, same request: the stored bytes with `Idempotent-Replayed: true`. The handler does not run.
- Same key, different request: 422 `idempotency_key_reuse`.
- Same key while the first request is still running: 409 `request_in_progress` with `Retry-After: 1`. The Redis lock is what makes this cheap, and the key is looked up in Postgres again after the lock is taken because the first request may have finished in between.
- 4xx answers are stored, so a replayed rejection is the same rejection. 5xx answers are not stored and the lock is released, so the client can retry under the same key.

Postgres is the record, Redis only stops two copies of one request running at once. If Redis is down the middleware answers 500 instead of running unprotected.

### The order cannot move along an edge that is not listed

`src/orders/state-machine.ts` is a list of eight `[from, event, to]` edges. The migration writes the same list into `order_transitions`, and `orders_guard` (a `BEFORE INSERT OR UPDATE` trigger) refuses any status change that is not a row there, and any insert that is not `pending`. A second trigger writes `order_events` from the same table. The application checks the edge first so the API can answer 409 with the edge named, and the trigger is what remains when something else writes to the table.

```
pending   --reserve--> reserved --pay--> paid --fulfil--> fulfilled
pending   --cancel---> cancelled
reserved  --cancel---> cancelled
reserved  --expire---> expired
paid      --refund---> refunded
fulfilled --refund---> refunded
```

The tests update `orders` with raw SQL for every one of the 34 status pairs that is not an edge and expect each to fail, and compare the table with the code's list.

`applyEvent` in `src/orders/transitions.ts` is the one path for a change. In one transaction it locks the order row, checks the edge, does the stock side effect (commit on pay, give back on cancel, expiry, and refund of an unshipped order; nothing on refund after fulfilment), writes the status, and queues the webhook rows. Paying an order whose hold has lapsed is refused on the database clock even before the sweeper has noticed.

### Reservations and expiry

Checkout commits the order and its lines, then reserves in the configured strategy. If stock is short the order is cancelled (a legal `pending -> cancelled` edge) and the buyer gets a 409. A partial unique index allows one live order per cart, so two checkouts of one cart under different keys cannot both succeed.

`sweepExpired` picks reserved orders past `reserve_expires_at` with `FOR UPDATE SKIP LOCKED`, so several API instances can sweep without waiting on each other or returning stock twice.

### Webhooks

An event is queued in the same transaction as the status change (a transactional outbox), one row per endpoint. A rolled-back change queues nothing.

- Signature header `x-checkout-signature: t=<unix seconds>,v1=<hex>`, where the hex is HMAC-SHA256 of `"<t>.<body>"`. The timestamp is inside the signed bytes. `verifySignature` (exported, used by the tests as the receiver) rejects a timestamp more than `WEBHOOK_TOLERANCE_SECONDS` (default 300) from now in either direction, compares in constant time, and accepts any of several `v1` entries so a secret can be rotated.
- Every attempt is signed afresh, so a retry an hour later is not stale.
- Delivery rows are claimed with a lease (`locked_until`) and `SKIP LOCKED`, and no transaction is open during the HTTP call. A worker that dies leaves its lease to run out. Delivery is therefore at least once, and receivers dedupe on the event `id` in the payload.
- Retry delay is `min(cap, base * 2^(attempt-1))`, half fixed and half random ("equal jitter"), so a burst of failures does not retry in step and the delay never collapses to zero.
- After `WEBHOOK_MAX_ATTEMPTS` the row becomes `dead`. The replay endpoints put dead rows back with a fresh attempt count.
- Redirects are not followed, and a 3xx counts as a failure.

### Two ways to take the last unit

Both live behind `ReserveStrategy.reserve(orderId, lines, expiresAt)` and both do the whole reservation in one transaction: the order moves to `reserved`, stock is taken for every line, reservation rows are written.

- **Pessimistic.** `SELECT ... WHERE sku = ANY(...) ORDER BY sku FOR UPDATE` locks every row in sku order in one statement (that ordering is what stops two multi-line baskets from deadlocking), checks stock, then one `UPDATE`. Buyers of a hot sku queue on the row lock.
- **Optimistic.** Read without a lock, then one `UPDATE ... WHERE version = <what I read>` per transaction. A short row count means a version moved, so the transaction is rolled back and retried after a jittered pause. A Postgres deadlock (40P01) between two retried baskets is treated the same way. After `OPTIMISTIC_MAX_RETRIES` it gives up with a 503 and the order is cancelled. That is a lost sale and never an oversell.

`LOCK_STRATEGY` picks one at startup. A third, `NaiveStrategy` (read, check, write the absolute value, no lock, no version), is in the code only so the race test can prove it would notice a broken strategy. It is not wired into the API.

## Tests

`npm test`: **115 tests in 14 files**, from the runner's own summary. The integration suites run against the real Postgres and Redis from the compose file; CI uses service containers. Nothing is mocked except the clock-free pure functions, which have plain unit tests.

| File | Covers |
|---|---|
| `unit.*.test.ts` | state machine, signing and verification, backoff, request hashing, config |
| `db.state-machine.test.ts` | the trigger against raw SQL, edge list equals table, audit trail |
| `strategies.test.ts` | both strategies: take, refuse, all-or-nothing baskets, repeated skus, double reserve |
| `transitions.test.ts` | stock effect of each event, racing events on one order, the outbox |
| `expiry.test.ts` | sweep, idempotent sweep, batches, three parallel sweepers, pay after lapse |
| `idempotency.test.ts` | replay, same key different body (422), same key on another path, ten parallel copies, 5xx not stored |
| `checkout.api.test.ts` | the full flow and the refusals, run once per strategy, including 30 parallel checkouts for 10 units |
| `webhooks.test.ts`, `webhooks.api.test.ts` | signed delivery, retry, dead letter, replay, parallel workers, leases, end to end through the API |
| `oversell.test.ts` | the race tests below |

### Oversell race (real Postgres)

80 buyers each want one unit of a sku with 20 in stock, one connection per buyer so all 80 are in flight together. Asserted for both strategies: exactly 20 sales, 60 refused for stock, zero contention failures, final stock 0, reserved quantity equal to the 20, and stock plus held equal to the starting stock. A second test sends 120 mixed one-, two- and three-line baskets over three skus and checks the same conservation rule per sku. The naive control sells all 80 and oversells by 60, which is how the harness shows it can fail.

Contention from three consecutive runs of the final code (M). Summed row-lock wait for the pessimistic buyers was 4.5 to 4.8 s over the 80:

| Strategy | Attempts for 80 buyers | Retries | Row-lock waits over 1 ms |
|---|---|---|---|
| Pessimistic | 80 | 0 | 80 of 80 |
| Optimistic | 359 to 391 | 279 to 311 | 0 |

## Benchmark

```bash
docker compose -p checkout-guard up -d --wait
npm run bench -- --concurrency 64 --reservations 4000
```

64 workers each loop on "reserve one pre-created pending order" until 4,000 reservations are measured, after a warm-up of 128 that is thrown away. Stock is far above demand, so this measures the cost of reserving and not of selling out. Latency is the wall time of one `reserve()` call including its retries. Three shapes of contention, each reseeded from empty tables for each strategy:

- hot row: every buyer wants the same sku
- spread: 100 skus, one line each, random
- baskets: three lines drawn at random from 10 skus

Result of the final run (M), Apple M1 Max, 10 cores, 32 GB, Postgres 16 in a Docker container under Colima (6 CPUs, 10 GiB), `fsync=off`, Node 24.14, pool of 68 connections, optimistic backoff 20 ms doubling to 500 ms, up to 500 retries. Zero failed reservations in every row.

| Scenario | Strategy | per sec | p50 ms | p95 ms | p99 ms | max ms | attempts | retries |
|---|---|---|---|---|---|---|---|---|
| hot row | pessimistic | 459 | 92.5 | 419.4 | 640.9 | 1402 | 4000 | 0 |
| hot row | optimistic | 333 | 6.0 | 1145.6 | 2558.6 | 6059 | 11265 | 7265 |
| spread, 100 skus | pessimistic | 3471 | 17.6 | 26.0 | 32.6 | 43 | 4000 | 0 |
| spread, 100 skus | optimistic | 2833 | 15.8 | 49.0 | 91.4 | 211 | 4920 | 920 |
| baskets, 3 of 10 skus | pessimistic | 655 | 11.9 | 590.3 | 1212.7 | 2733 | 4000 | 0 |
| baskets, 3 of 10 skus | optimistic | 402 | 20.3 | 879.6 | 2015.1 | 4087 | 11493 | 7493 |

What it shows on this setup:

- With little contention (spread) the two are close, and optimistic's retries are rare (920 over 4,000). Pessimistic is a little faster and has the shorter tail.
- On a hot row optimistic has the better median (6 ms against 92 ms), because a buyer that wins the version race never waits. It also has the worse tail: there is no queue, so an unlucky buyer can lose many rounds (p99 2.6 s against 0.64 s, max 6 s). The lock queue in pessimistic is closer to first come, first served.
- Optimistic pays for contention in wasted work: 7,265 thrown-away transactions to make 4,000 reservations on the hot row.
- The numbers move between runs. Single runs of the same configuration during tuning gave 241 and then 333 per second for the optimistic hot row, so differences of a few tens of percent here are within noise. Each figure is one run and the runs were not repeated.

### How the numbers got here

Each step was run with the same command (single runs, concurrency 64, 4,000 reservations).

| Step | pessimistic hot row, per sec / p99 ms | pessimistic baskets | optimistic hot row | optimistic baskets |
|---|---|---|---|---|
| First working version | 233 / 1318 | 189 / 4198 | 77 / 4341 | 118 / 5939 |
| Order transition first, so the product row is held for three statements instead of nine | 455 / 659 | 279 / 3036 | 97 / 3572 | 139 / 4953 |
| One `UPDATE` and one `INSERT` for all lines, optimistic retries a deadlock | 384 / 796 | 627 / 1247 | 74 / 4232 | 150 / 4913 |
| Backoff 20 ms doubling to 500 ms (was 2 ms to 50 ms) | 459 / 641 | 655 / 1213 | 333 / 2559 | 402 / 2015 |

Backoff ceiling on the optimistic hot row alone, after the second step (single runs): 10 ms gave 73 per second and 55,992 retries, 50 ms gave 74 and 55,637, 200 ms gave 129 and 28,999, base 20 ms to 500 ms gave 241 and 9,468. With 64 contenders on one row a short pause just means the same crowd collides again.

## Limits

- One Postgres primary. Nothing here is sharded, and the benchmark is one machine with the database in a VM, so absolute numbers say little about production hardware. The ratios between strategies are the useful part.
- The hold's expiry time is computed by the API from its own clock, while "has this lapsed" is decided on the database clock. On one host they agree. With several API hosts, clock skew shifts the hold length by the skew.
- Webhook delivery is at least once. A crash between a successful HTTP call and the row update sends the event again.
- Webhook endpoints are accepted if they are http or https. There is no block on private addresses, which a hosted service would need.
- Payment is a state change, not a payment provider call. `pay` just means "money arrived".
- No authentication, rate limiting or tenant model. The idempotency key space is global, so a deployment with several clients would prefix keys per client.
- If the idempotency row cannot be written after a handler has already committed, the client gets a 500 and a retry will run the handler again. Closing that gap needs the handler and the key write in one transaction, which this version does not do.
- Stock changes come only through reservations and returns. There is no endpoint to restock.
- The benchmark does not cover failure injection (a Postgres restart mid-run, a Redis outage) and the tests do not either.

## Layout

```
src/
  idempotency/   request hashing, middleware
  inventory/     strategies, expiry sweeper, strategy provider
  orders/        state machine, applyEvent, controller and service
  carts/         cart and checkout
  webhooks/      signing, backoff, outbox, delivery, worker, controller
  schema.ts      DDL, triggers
test/            unit and integration suites
scripts/bench.ts latency benchmark
```

## License

MIT
