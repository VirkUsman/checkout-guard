// Reservation latency for the two locking strategies against a real Postgres.
//
//   docker compose -p checkout-guard up -d --wait
//   npm run bench -- --concurrency 64 --reservations 4000
//   npm run bench -- --only "hot row" --cap-ms 200      (one scenario, another backoff ceiling)
//
// Node strips the types itself, so nothing needs building first.
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { loadConfig } from "../src/config.ts";
import { OptimisticStrategy, PessimisticStrategy, type Line, type ReserveStrategy } from "../src/inventory/strategies.ts";
import { makePool } from "../src/pg.ts";
import { migrate } from "../src/schema.ts";

interface Args {
  concurrency: number;
  reservations: number;
  maxRetries: number;
  baseMs: number;
  capMs: number;
  only: string | undefined;
  json: string | undefined;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { concurrency: 64, reservations: 4000, maxRetries: 500, baseMs: 20, capMs: 500, only: undefined, json: undefined };
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--concurrency") out.concurrency = Number(v);
    else if (k === "--reservations") out.reservations = Number(v);
    else if (k === "--max-retries") out.maxRetries = Number(v);
    else if (k === "--base-ms") out.baseMs = Number(v);
    else if (k === "--cap-ms") out.capMs = Number(v);
    else if (k === "--only") out.only = v;
    else if (k === "--json") out.json = v;
    else throw new Error(`unknown argument ${k}`);
  }
  if (!(out.concurrency >= 1 && out.reservations >= out.concurrency)) throw new Error("need reservations >= concurrency >= 1");
  return out;
}

interface Scenario {
  name: string;
  skus: number;
  /** Lines per basket, drawn at random from the skus. */
  basket: number;
}

const SCENARIOS: Scenario[] = [
  { name: "hot row: 1 sku, 1 line", skus: 1, basket: 1 },
  { name: "spread: 100 skus, 1 line", skus: 100, basket: 1 },
  { name: "baskets: 10 skus, 3 lines", skus: 10, basket: 3 },
];

function pick(skus: number, n: number): Line[] {
  const chosen = new Set<number>();
  while (chosen.size < Math.min(n, skus)) chosen.add(Math.floor(Math.random() * skus));
  return [...chosen].map((i) => ({ sku: `SKU-${i}`, qty: 1 }));
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] as number;
}

interface Result {
  strategy: string;
  scenario: string;
  ok: number;
  refused: number;
  failed: number;
  seconds: number;
  perSecond: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  attempts: number;
  retries: number;
  exhausted: number;
  lockWaits: number;
  lockWaitMs: number;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();
  const pool = makePool(cfg.databaseUrl, args.concurrency + 4);
  await migrate(pool);

  const makers: Array<[string, () => ReserveStrategy]> = [
    ["pessimistic", () => new PessimisticStrategy(pool)],
    ["optimistic", () => new OptimisticStrategy(pool, { maxRetries: args.maxRetries, baseBackoffMs: args.baseMs, capMs: args.capMs })],
  ];
  const results: Result[] = [];

  for (const scenario of SCENARIOS.filter((sc) => !args.only || sc.name.startsWith(args.only))) {
    for (const [name, make] of makers) {
      const total = args.reservations;
      const warmup = args.concurrency * 2;
      await pool.query(`TRUNCATE webhook_deliveries, webhook_endpoints, order_events, reservations, order_items, orders,
                        cart_items, carts, products RESTART IDENTITY CASCADE`);
      // Stock is far above demand, so this measures the cost of reserving and not of selling out.
      await pool.query(
        "INSERT INTO products (sku, name, price_cents, on_hand) SELECT 'SKU-' || g, 'p' || g, 100, $2 FROM generate_series(0, $1 - 1) g",
        [scenario.skus, (total + warmup) * scenario.basket],
      );
      const ids = Array.from({ length: total + warmup }, () => randomUUID());
      await pool.query("INSERT INTO orders (id, status, total_cents) SELECT unnest($1::uuid[]), 'pending', 0", [ids]);

      const strategy = make();
      const expiresAt = new Date(Date.now() + 3600_000);
      const runPhase = async (from: number, to: number, record: number[] | undefined): Promise<{ ok: number; refused: number; failed: number }> => {
        let next = from;
        const tally = { ok: 0, refused: 0, failed: 0 };
        await Promise.all(
          Array.from({ length: args.concurrency }, async () => {
            for (;;) {
              const i = next++;
              if (i >= to) return;
              const t0 = performance.now();
              try {
                const out = await strategy.reserve(ids[i] as string, pick(scenario.skus, scenario.basket), expiresAt);
                if (out.ok) tally.ok++;
                else tally.refused++;
              } catch {
                tally.failed++;
              }
              record?.push(performance.now() - t0);
            }
          }),
        );
        return tally;
      };

      await runPhase(0, warmup, undefined);
      for (const k of Object.keys(strategy.stats) as Array<keyof typeof strategy.stats>) strategy.stats[k] = 0;
      const lat: number[] = [];
      const t0 = performance.now();
      const tally = await runPhase(warmup, warmup + total, lat);
      const seconds = (performance.now() - t0) / 1000;
      lat.sort((a, b) => a - b);

      results.push({
        strategy: name,
        scenario: scenario.name,
        ...tally,
        seconds,
        perSecond: total / seconds,
        p50: percentile(lat, 0.5),
        p95: percentile(lat, 0.95),
        p99: percentile(lat, 0.99),
        max: lat[lat.length - 1] as number,
        ...strategy.stats,
      });
    }
  }

  await pool.query(`TRUNCATE webhook_deliveries, webhook_endpoints, order_events, reservations, order_items, orders,
                    cart_items, carts, products RESTART IDENTITY CASCADE`);
  await pool.end();

  console.log(`concurrency ${args.concurrency}, ${args.reservations} measured reservations per run, optimistic max retries ${args.maxRetries}, backoff ${args.baseMs} ms doubling to ${args.capMs} ms\n`);
  console.log("| scenario | strategy | ok | failed | per sec | p50 ms | p95 ms | p99 ms | max ms | attempts | retries | lock waits |");
  console.log("|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const r of results) {
    console.log(
      `| ${r.scenario} | ${r.strategy} | ${r.ok} | ${r.failed} | ${r.perSecond.toFixed(0)} | ${r.p50.toFixed(1)} | ${r.p95.toFixed(1)} | ${r.p99.toFixed(1)} | ${r.max.toFixed(1)} | ${r.attempts} | ${r.retries} | ${r.lockWaits} |`,
    );
  }
  if (args.json) writeFileSync(args.json, JSON.stringify({ args, results }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
