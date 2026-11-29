import { BadRequestException } from "@nestjs/common";

type Obj = Record<string, unknown>;

export function asObject(body: unknown): Obj {
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new BadRequestException("the body must be a JSON object");
  return body as Obj;
}

export function str(obj: Obj, field: string, max = 200): string {
  const v = obj[field];
  if (typeof v !== "string" || v.trim() === "" || v.length > max) throw new BadRequestException(`${field} must be a non-empty string of at most ${max} characters`);
  return v;
}

export function int(obj: Obj, field: string, min: number, max = 1_000_000): number {
  const v = obj[field];
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new BadRequestException(`${field} must be an integer between ${min} and ${max}`);
  }
  return v;
}

export function uuid(value: string, what: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new BadRequestException(`${what} is not a valid id`);
  return value;
}

export function httpUrl(obj: Obj, field: string): string {
  const raw = str(obj, field, 2000);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new BadRequestException(`${field} must be a URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new BadRequestException(`${field} must be an http or https URL`);
  return u.toString();
}
