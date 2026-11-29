import { describe, expect, it } from "vitest";
import { backoffMs } from "../src/webhooks/backoff.ts";

const opts = { baseMs: 1000, capMs: 60_000 };

describe("backoffMs", () => {
  it("doubles the ceiling each attempt", () => {
    const top = [1, 2, 3, 4, 5, 6].map((a) => backoffMs(a, opts, () => 1));
    expect(top).toEqual([1000, 2000, 4000, 8000, 16000, 32000]);
  });

  it("keeps half as a floor, so jitter never collapses the spacing", () => {
    const low = [1, 2, 3, 4].map((a) => backoffMs(a, opts, () => 0));
    expect(low).toEqual([500, 1000, 2000, 4000]);
  });

  it("stops growing at the cap", () => {
    expect(backoffMs(10, opts, () => 1)).toBe(60_000);
    expect(backoffMs(40, opts, () => 1)).toBe(60_000);
    expect(backoffMs(40, opts, () => 0)).toBe(30_000);
  });

  it("spreads real draws inside [ceiling/2, ceiling]", () => {
    const seen = new Set<number>();
    for (let i = 0; i < 200; i++) {
      const d = backoffMs(4, opts);
      expect(d).toBeGreaterThanOrEqual(4000);
      expect(d).toBeLessThanOrEqual(8000);
      seen.add(d);
    }
    expect(seen.size).toBeGreaterThan(50);
  });
});
