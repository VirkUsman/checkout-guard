import { describe, expect, it } from "vitest";
import {
  IllegalTransitionError,
  ORDER_EVENTS,
  ORDER_STATUSES,
  TRANSITIONS,
  eventsFrom,
  isTerminal,
  nextStatus,
} from "../src/orders/state-machine.ts";

describe("order state machine", () => {
  it("walks the happy path", () => {
    let s = nextStatus("pending", "reserve");
    s = nextStatus(s, "pay");
    s = nextStatus(s, "fulfil");
    expect(s).toBe("fulfilled");
  });

  it("allows refund after payment and after fulfilment", () => {
    expect(nextStatus("paid", "refund")).toBe("refunded");
    expect(nextStatus("fulfilled", "refund")).toBe("refunded");
  });

  it("refuses every pair that is not an edge", () => {
    let refused = 0;
    for (const from of ORDER_STATUSES) {
      for (const event of ORDER_EVENTS) {
        const legal = TRANSITIONS.some(([f, e]) => f === from && e === event);
        if (legal) continue;
        expect(() => nextStatus(from, event)).toThrow(IllegalTransitionError);
        refused++;
      }
    }
    // 7 statuses x 6 events = 42 pairs, 8 of them are edges.
    expect(refused).toBe(34);
  });

  it("has no way out of cancelled, expired and refunded", () => {
    for (const s of ["cancelled", "expired", "refunded"] as const) {
      expect(isTerminal(s)).toBe(true);
      expect(eventsFrom(s)).toEqual([]);
    }
    expect(isTerminal("paid")).toBe(false);
  });

  it("does not let an expired order be paid", () => {
    expect(() => nextStatus("expired", "pay")).toThrow(/cannot pay an order that is expired/);
  });
});
