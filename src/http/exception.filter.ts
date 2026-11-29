import { Catch, HttpException, Logger, type ArgumentsHost, type ExceptionFilter } from "@nestjs/common";
import type { Response } from "express";
import { ContentionError, InsufficientStockError, NotFoundError, ReservationExpiredError } from "../errors.ts";
import { IllegalTransitionError } from "../orders/state-machine.ts";

interface Mapped {
  status: number;
  error: string;
  message: string;
  extra?: Record<string, unknown>;
}

function map(err: unknown): Mapped | undefined {
  if (err instanceof NotFoundError) return { status: 404, error: "not_found", message: err.message };
  if (err instanceof IllegalTransitionError) {
    return { status: 409, error: "illegal_transition", message: err.message, extra: { from: err.from, event: err.event } };
  }
  if (err instanceof ReservationExpiredError) return { status: 409, error: "reservation_expired", message: err.message };
  if (err instanceof InsufficientStockError) {
    return { status: 409, error: "insufficient_stock", message: err.message, extra: { sku: err.sku, orderId: err.orderId } };
  }
  if (err instanceof ContentionError) return { status: 503, error: "contention", message: err.message };
  const code = (err as { code?: string }).code;
  // Postgres: check_violation (the order trigger), unique_violation, foreign_key_violation.
  if (code === "23514") return { status: 409, error: "illegal_transition", message: (err as Error).message };
  if (code === "23505") return { status: 409, error: "conflict", message: "that already exists" };
  if (code === "23503") return { status: 409, error: "conflict", message: "it refers to something that does not exist" };
  return undefined;
}

@Catch()
export class DomainExceptionFilter implements ExceptionFilter {
  private readonly log = new Logger("http");

  catch(err: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (err instanceof HttpException) {
      const body = err.getResponse();
      if (typeof body === "object" && typeof (body as { error?: unknown }).error === "string" && "message" in body && !("statusCode" in body)) {
        res.status(err.getStatus()).json(body);
        return;
      }
      const message = typeof body === "string" ? body : ((body as { message?: unknown }).message ?? err.message);
      res.status(err.getStatus()).json({ error: err.getStatus() === 400 ? "bad_request" : "http_error", message });
      return;
    }
    const mapped = map(err);
    if (mapped) {
      res.status(mapped.status).json({ error: mapped.error, message: mapped.message, ...mapped.extra });
      return;
    }
    this.log.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    res.status(500).json({ error: "internal", message: "something went wrong" });
  }
}
