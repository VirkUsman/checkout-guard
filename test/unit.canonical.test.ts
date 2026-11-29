import { describe, expect, it } from "vitest";
import { canonicalJson, requestHash } from "../src/idempotency/canonical.ts";

describe("canonicalJson", () => {
  it("ignores key order at every depth", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 1, x: 2 }], c: null } })).toBe(canonicalJson({ a: { c: null, d: [1, { x: 2, y: 1 }] }, b: 1 }));
  });

  it("keeps array order and drops undefined", () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
    expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson({ a: 1 }));
  });
});

describe("requestHash", () => {
  const base = requestHash("POST", "/carts/1/items", { sku: "A", qty: 1 });

  it("is the same for the same request in another key order", () => {
    expect(requestHash("post", "/carts/1/items", { qty: 1, sku: "A" })).toBe(base);
  });

  it("changes with the body, the path, the query and the method", () => {
    expect(requestHash("POST", "/carts/1/items", { sku: "A", qty: 2 })).not.toBe(base);
    expect(requestHash("POST", "/carts/2/items", { sku: "A", qty: 1 })).not.toBe(base);
    expect(requestHash("POST", "/carts/1/items?x=1", { sku: "A", qty: 1 })).not.toBe(base);
    expect(requestHash("PUT", "/carts/1/items", { sku: "A", qty: 1 })).not.toBe(base);
  });

  it("treats a missing body and null alike", () => {
    expect(requestHash("POST", "/x", undefined)).toBe(requestHash("POST", "/x", null));
  });
});
