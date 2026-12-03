import { ErrorCodes, errorShape } from "../../packages/gateway-protocol/src/index.js";
import { isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";

/** Where the gateway spent the time when it answers busy, so a client can say so. */
export type GatewayBusyReason = "gateway_busy" | "worker_queue" | "worker_timeout" | "database";

function seconds(ms: number): string {
  return `${Math.max(1, Math.round(ms / 1000))} s`;
}

/** The request never started: too many requests were already waiting to start. */
export function gatewayStartBusyError() {
  return errorShape(
    ErrorCodes.UNAVAILABLE,
    "The gateway is busy: too many requests are waiting to start. Please try again in a moment.",
    { retryable: true, retryAfterMs: 1_000, details: { reason: "gateway_busy" } },
  );
}

/**
 * A handler failed because a worker queue, a worker deadline or the database was busy. Answer
 * with a retryable error that says which, instead of the raw worker error.
 */
export function resolveGatewayBusyError(error: unknown) {
  if (isSqliteLockError(error)) {
    return errorShape(ErrorCodes.UNAVAILABLE, "The database is busy. Please try again.", {
      retryable: true,
      retryAfterMs: 1_000,
      details: { reason: "database" },
    });
  }
  if (!(error instanceof WorkerTaskError) || error.code === "failed") {
    return undefined;
  }
  const timing =
    error.pool !== undefined && error.queuedMs !== undefined && error.runMs !== undefined
      ? { pool: error.pool, queuedMs: error.queuedMs, runMs: error.runMs }
      : undefined;
  const reason: GatewayBusyReason = error.code === "timeout" ? "worker_timeout" : "worker_queue";
  const message = !timing
    ? "The gateway is busy. Please try again in a moment."
    : error.code === "timeout"
      ? `The gateway is busy: ${timing.pool} work ran for ${seconds(timing.runMs)} after waiting ${seconds(timing.queuedMs)} and was stopped. Please try again.`
      : `The gateway is busy: ${timing.pool} work waited ${seconds(timing.queuedMs)} and did not start. Please try again.`;
  return errorShape(ErrorCodes.UNAVAILABLE, message, {
    retryable: true,
    retryAfterMs: 1_000,
    details: { reason, ...timing },
  });
}
