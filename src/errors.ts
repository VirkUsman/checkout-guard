export class NotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found`);
    this.name = "NotFoundError";
  }
}

export class ReservationExpiredError extends Error {
  constructor(orderId: string) {
    super(`the reservation for order ${orderId} has run out`);
    this.name = "ReservationExpiredError";
  }
}

export class InsufficientStockError extends Error {
  sku: string;
  orderId: string | undefined;
  constructor(sku: string, orderId?: string) {
    super(`not enough stock for ${sku}`);
    this.sku = sku;
    this.orderId = orderId;
    this.name = "InsufficientStockError";
  }
}

/** The optimistic strategy lost the version race more times than it is allowed to retry. */
export class ContentionError extends Error {
  attempts: number;
  constructor(attempts: number) {
    super(`gave up after ${attempts} attempts on a contended row`);
    this.attempts = attempts;
    this.name = "ContentionError";
  }
}
