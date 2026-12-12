import { Response } from "express";

/** A temporary condition: the client should retry after `retryAfter` seconds. */
export class ServiceUnavailableError extends Error {
  constructor(message: string, public retryAfter: number = 5) {
    super(message);
    this.name = "ServiceUnavailableError";
  }
}

/**
 * Bounds a Redis call made while a request waits. The shared client retries
 * forever (BullMQ needs that), so without this a request hangs while Redis is
 * down. The command itself stays queued and may still run when Redis returns.
 */
export function withRedisTimeout<T>(call: Promise<T>, ms = 1000): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ServiceUnavailableError("Redis did not respond")), ms);
  });
  return Promise.race([call, timeout]).finally(() => clearTimeout(timer));
}

/** True when the request never got a database connection, so nothing was written. */
export function isDatabaseBusy(err: any): boolean {
  if (err?.code === "P2024" || err?.code === "P2037") return true; // pool timeout, too many connections
  return err?.code === "P2028" && String(err.message).includes("Unable to start a transaction");
}

/** Answers 503 with Retry-After for temporary failures. Returns false for any other error. */
export function sendIfUnavailable(res: Response, err: any): boolean {
  if (!(err instanceof ServiceUnavailableError) && !isDatabaseBusy(err)) return false;
  const retryAfter = err.retryAfter ?? 5;
  res.setHeader("Retry-After", String(retryAfter));
  res.status(503).json({ error: "Service Unavailable", message: "The service is busy. Retry shortly.", retryAfter });
  return true;
}
