export const ORDER_STATUSES = ["pending", "reserved", "paid", "fulfilled", "cancelled", "expired", "refunded"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ORDER_EVENTS = ["reserve", "pay", "fulfil", "cancel", "expire", "refund"] as const;
export type OrderEvent = (typeof ORDER_EVENTS)[number];

/**
 * Every legal edge: [from, event, to]. The same list is written into the
 * order_transitions table by the migration, and a database trigger refuses any
 * status change that is not a row there. A test compares the two lists.
 *
 *   pending  --reserve--> reserved --pay--> paid --fulfil--> fulfilled
 *   pending  --cancel---> cancelled
 *   reserved --cancel---> cancelled
 *   reserved --expire---> expired
 *   paid     --refund---> refunded
 *   fulfilled --refund--> refunded
 */
export const TRANSITIONS: ReadonlyArray<readonly [OrderStatus, OrderEvent, OrderStatus]> = [
  ["pending", "reserve", "reserved"],
  ["pending", "cancel", "cancelled"],
  ["reserved", "pay", "paid"],
  ["reserved", "cancel", "cancelled"],
  ["reserved", "expire", "expired"],
  ["paid", "fulfil", "fulfilled"],
  ["paid", "refund", "refunded"],
  ["fulfilled", "refund", "refunded"],
];

export class IllegalTransitionError extends Error {
  from: OrderStatus;
  event: OrderEvent;
  constructor(from: OrderStatus, event: OrderEvent) {
    super(`cannot ${event} an order that is ${from}`);
    this.from = from;
    this.event = event;
    this.name = "IllegalTransitionError";
  }
}

export function nextStatus(from: OrderStatus, event: OrderEvent): OrderStatus {
  const edge = TRANSITIONS.find(([f, e]) => f === from && e === event);
  if (!edge) throw new IllegalTransitionError(from, event);
  return edge[2];
}

export function isTerminal(status: OrderStatus): boolean {
  return !TRANSITIONS.some(([from]) => from === status);
}

export function eventsFrom(status: OrderStatus): OrderEvent[] {
  return TRANSITIONS.filter(([from]) => from === status).map(([, e]) => e);
}
