import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";

describe("loadConfig", () => {
  it("falls back to the compose ports", () => {
    const cfg = loadConfig({});
    expect(cfg.databaseUrl).toContain(":55443/");
    expect(cfg.redisUrl).toContain(":56443");
    expect(cfg.lockStrategy).toBe("pessimistic");
    expect(cfg.workers).toBe(true);
  });

  it("reads overrides", () => {
    const cfg = loadConfig({ PORT: "8080", LOCK_STRATEGY: "optimistic", WORKERS: "off", WEBHOOK_MAX_ATTEMPTS: "3" });
    expect(cfg).toMatchObject({ port: 8080, lockStrategy: "optimistic", workers: false, webhookMaxAttempts: 3 });
  });

  it("rejects a bad strategy and a non-integer", () => {
    expect(() => loadConfig({ LOCK_STRATEGY: "hopeful" })).toThrow(/LOCK_STRATEGY/);
    expect(() => loadConfig({ PORT: "abc" })).toThrow(/PORT/);
    expect(() => loadConfig({ POOL_SIZE: "0" })).toThrow(/POOL_SIZE/);
  });
});
