export const CONFIG = Symbol("CONFIG");

export type LockStrategyName = "pessimistic" | "optimistic";

export interface Config {
  port: number;
  databaseUrl: string;
  redisUrl: string;
  poolSize: number;
  lockStrategy: LockStrategyName;
  /** How many times the optimistic strategy retries a lost version race before giving up. */
  optimisticMaxRetries: number;
  reservationTtlSeconds: number;
  expirySweepMs: number;
  webhookPollMs: number;
  webhookTimeoutMs: number;
  webhookMaxAttempts: number;
  webhookBackoffBaseMs: number;
  webhookBackoffCapMs: number;
  /** Signatures older (or newer) than this many seconds are rejected by verifySignature. */
  webhookToleranceSeconds: number;
  /** Turn the two background loops off, for tests that call runOnce() themselves. */
  workers: boolean;
}

function int(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 0): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name} must be an integer >= ${min}, got "${raw}"`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const strategy = env.LOCK_STRATEGY ?? "pessimistic";
  if (strategy !== "pessimistic" && strategy !== "optimistic") {
    throw new Error(`LOCK_STRATEGY must be pessimistic or optimistic, got "${strategy}"`);
  }
  return {
    port: int(env, "PORT", 3000),
    databaseUrl: env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:55443/checkout_guard",
    redisUrl: env.REDIS_URL ?? "redis://localhost:56443",
    poolSize: int(env, "POOL_SIZE", 20, 1),
    lockStrategy: strategy,
    optimisticMaxRetries: int(env, "OPTIMISTIC_MAX_RETRIES", 50),
    reservationTtlSeconds: int(env, "RESERVATION_TTL_SECONDS", 900, 1),
    expirySweepMs: int(env, "EXPIRY_SWEEP_MS", 5000, 10),
    webhookPollMs: int(env, "WEBHOOK_POLL_MS", 1000, 10),
    webhookTimeoutMs: int(env, "WEBHOOK_TIMEOUT_MS", 5000, 10),
    webhookMaxAttempts: int(env, "WEBHOOK_MAX_ATTEMPTS", 8, 1),
    webhookBackoffBaseMs: int(env, "WEBHOOK_BACKOFF_BASE_MS", 1000, 1),
    webhookBackoffCapMs: int(env, "WEBHOOK_BACKOFF_CAP_MS", 600000, 1),
    webhookToleranceSeconds: int(env, "WEBHOOK_TOLERANCE_SECONDS", 300, 1),
    workers: env.WORKERS !== "off",
  };
}
