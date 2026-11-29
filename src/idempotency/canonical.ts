import { createHash } from "node:crypto";

/** JSON with object keys sorted at every depth, so {a,b} and {b,a} hash alike. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** What "the same request" means: same method, same path and query, same body. */
export function requestHash(method: string, url: string, body: unknown): string {
  return createHash("sha256").update(`${method.toUpperCase()}\n${url}\n${canonicalJson(body ?? null)}`).digest("hex");
}
