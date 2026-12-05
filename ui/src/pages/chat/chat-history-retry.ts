import { GatewayRequestError } from "../../api/gateway.ts";

/** A busy history read is retried at most this many times, and each retry is shown. */
export const CHAT_HISTORY_MAX_RETRIES = 2;
const DEFAULT_RETRY_MS = 500;
const MAX_RETRY_MS = 5_000;
const BUSY_REASONS = new Set(["gateway_busy", "worker_queue", "worker_timeout", "database"]);

/** Whether the gateway or the network is the slow part, so the user is told which. */
export type ChatRequestSlowCause = "gateway" | "network";

export type ChatHistoryRetryStatus = {
  attempt: number;
  max: number;
  cause: ChatRequestSlowCause;
};

export function isRetryableStartupUnavailable(
  err: unknown,
  method: string,
): err is GatewayRequestError {
  if (!(err instanceof GatewayRequestError)) {
    return false;
  }
  if (err.gatewayCode !== "UNAVAILABLE" || !err.retryable) {
    return false;
  }
  const details = err.details;
  if (!details || typeof details !== "object") {
    return true;
  }
  const detailMethod = (details as { method?: unknown }).method;
  return typeof detailMethod !== "string" || detailMethod === method;
}

/** A retry comes when the gateway asks for it, within bounds. */
export function resolveStartupRetryDelayMs(err: GatewayRequestError): number {
  const requested = typeof err.retryAfterMs === "number" ? err.retryAfterMs : DEFAULT_RETRY_MS;
  return Math.min(Math.max(requested, 100), MAX_RETRY_MS);
}

/** An answer from the gateway saying it was busy, as opposed to no answer at all. */
export function isGatewayBusyError(err: unknown): err is GatewayRequestError {
  if (!(err instanceof GatewayRequestError) || err.gatewayCode !== "UNAVAILABLE") {
    return false;
  }
  const reason = (err.details as { reason?: unknown } | undefined)?.reason;
  return err.retryable || (typeof reason === "string" && BUSY_REASONS.has(reason));
}

/**
 * The gateway is the slow part when it answered busy, or when the socket still hears its
 * heartbeat but no answer came; otherwise the connection itself is slow or gone.
 */
export function classifyChatRequestSlowCause(
  err: unknown,
  client?: { readonly needsWakeReconnect: boolean } | null,
): ChatRequestSlowCause {
  return isGatewayBusyError(err) || client?.needsWakeReconnect === false ? "gateway" : "network";
}

/** A newer read from this connection replaced this one; the newer read carries the answer. */
export function isSupersededHistoryRead(err: unknown): boolean {
  return (
    err instanceof GatewayRequestError &&
    (err.details as { reason?: unknown } | undefined)?.reason === "superseded"
  );
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
