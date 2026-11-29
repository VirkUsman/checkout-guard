import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "x-checkout-signature";

/** HMAC-SHA256 over `${timestamp}.${body}`. The timestamp is inside the signed bytes, so it cannot be swapped. */
function mac(secret: string, timestampSec: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestampSec}.${body}`).digest("hex");
}

/** Header value: `t=<unix seconds>,v1=<hex>`. */
export function sign(secret: string, body: string, timestampSec: number): string {
  return `t=${timestampSec},v1=${mac(secret, timestampSec, body)}`;
}

export type VerifyResult = { ok: true } | { ok: false; reason: "malformed" | "stale" | "mismatch" };

/**
 * The receiver's side. Rejects a signature whose timestamp is more than
 * toleranceSec away from now in either direction, which is the replay window:
 * a captured request is useless once it is older than that. Any v1 entry may
 * match, so a secret can be rotated by sending both signatures for a while.
 */
export function verifySignature(
  secret: string,
  header: string | undefined,
  body: string,
  nowSec: number,
  toleranceSec: number,
): VerifyResult {
  if (!header) return { ok: false, reason: "malformed" };
  let ts: number | undefined;
  const candidates: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) return { ok: false, reason: "malformed" };
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === "t") ts = /^\d{1,12}$/.test(v) ? Number(v) : undefined;
    else if (k === "v1") candidates.push(v);
  }
  if (ts === undefined || candidates.length === 0) return { ok: false, reason: "malformed" };
  if (Math.abs(nowSec - ts) > toleranceSec) return { ok: false, reason: "stale" };

  const expected = Buffer.from(mac(secret, ts, body), "hex");
  for (const c of candidates) {
    const got = Buffer.from(c, "hex");
    if (got.length === expected.length && timingSafeEqual(got, expected)) return { ok: true };
  }
  return { ok: false, reason: "mismatch" };
}
