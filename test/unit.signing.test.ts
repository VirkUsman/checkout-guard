import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sign, verifySignature } from "../src/webhooks/signing.ts";

const secret = "whsec_test";
const body = JSON.stringify({ id: "e1", type: "order.paid" });
const now = 1_800_000_000;

describe("webhook signature", () => {
  it("matches an independent HMAC-SHA256 over timestamp.body", () => {
    const expected = createHmac("sha256", secret).update(`${now}.${body}`).digest("hex");
    expect(sign(secret, body, now)).toBe(`t=${now},v1=${expected}`);
  });

  it("verifies a fresh signature", () => {
    expect(verifySignature(secret, sign(secret, body, now), body, now + 2, 300)).toEqual({ ok: true });
  });

  it("rejects a changed body, a wrong secret and a tampered timestamp", () => {
    const header = sign(secret, body, now);
    expect(verifySignature(secret, header, body + " ", now, 300)).toEqual({ ok: false, reason: "mismatch" });
    expect(verifySignature("other", header, body, now, 300)).toEqual({ ok: false, reason: "mismatch" });
    const swapped = header.replace(`t=${now}`, `t=${now + 10}`);
    expect(verifySignature(secret, swapped, body, now + 10, 300)).toEqual({ ok: false, reason: "mismatch" });
  });

  it("rejects a replay outside the window, in both directions", () => {
    const header = sign(secret, body, now);
    expect(verifySignature(secret, header, body, now + 300, 300)).toEqual({ ok: true });
    expect(verifySignature(secret, header, body, now + 301, 300)).toEqual({ ok: false, reason: "stale" });
    expect(verifySignature(secret, header, body, now - 301, 300)).toEqual({ ok: false, reason: "stale" });
  });

  it("rejects malformed headers without throwing", () => {
    for (const h of [undefined, "", "garbage", "t=abc,v1=00", "v1=00", `t=${now}`, `t=${now},v1=zz`]) {
      const r = verifySignature(secret, h, body, now, 300);
      expect(r.ok).toBe(false);
    }
  });

  it("accepts either of two v1 entries, for secret rotation", () => {
    const old = sign("old-secret", body, now).split("v1=")[1];
    const fresh = sign(secret, body, now).split("v1=")[1];
    expect(verifySignature(secret, `t=${now},v1=${old},v1=${fresh}`, body, now, 300)).toEqual({ ok: true });
  });
});
