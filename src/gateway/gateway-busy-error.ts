import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../packages/gateway-protocol/src/index.js";
import { isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";
import { hasSqliteWorkerOutcomeUnknown } from "../infra/sqlite-worker-contract.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";

/** Where the gateway spent the time when it answers busy, so a client can say so. */
export type GatewayBusyReason = "gateway_busy" | "worker_queue" | "worker_timeout" | "database";

/** Whole seconds, at least one, for a busy message a person reads. */
export function formatBusySeconds(ms: number): string {
  return `${Math.max(1, Math.round(ms / 1000))} s`;
}

/** A pool-raised failure knows its pool and where its time went. */
export function readWorkerTaskTiming(error: WorkerTaskError) {
  return error.pool !== undefined && error.queuedMs !== undefined && error.runMs !== undefined
    ? { pool: error.pool, queuedMs: error.queuedMs, runMs: error.runMs }
    : undefined;
}

/** The request never started: too many requests were already waiting to start. */
export function gatewayStartBusyError(): ErrorShape {
  return errorShape(
    ErrorCodes.UNAVAILABLE,
    "The gateway is busy: too many requests are waiting to start. Please try again in a moment.",
    { retryable: true, retryAfterMs: 1_000, details: { reason: "gateway_busy" } },
  );
}

/**
 * A pool refused the work at admission: it names itself, but the work never queued or ran, so
 * "waited" would report a wait that did not happen.
 */
export function isAdmissionRefusal(timing: { queuedMs: number; runMs: number }): boolean {
  return timing.queuedMs === 0 && timing.runMs === 0;
}

/**
 * Work that failed because a worker queue or a worker deadline was busy: a retryable answer that
 * names the pool and where the time went. Other worker failures are left to the caller.
 */
export function resolveWorkerBusyError(error: unknown, method?: string): ErrorShape | undefined {
  if (!(error instanceof WorkerTaskError)) {
    return undefined;
  }
  const methodDetails = method ? { method } : {};
  const timing = readWorkerTaskTiming(error);
  if (error.code === "overloaded") {
    // Without timing the pending caps refused the work; keep the answer clients already know.
    return timing
      ? errorShape(
          ErrorCodes.UNAVAILABLE,
          isAdmissionRefusal(timing)
            ? `The gateway is busy: ${timing.pool} is full and did not accept the work. Please try again.`
            : `The gateway is busy: ${timing.pool} work waited ${formatBusySeconds(timing.queuedMs)} and did not start. Please try again.`,
          {
            retryable: true,
            retryAfterMs: 1_000,
            details: { ...methodDetails, reason: "worker_queue", ...timing },
          },
        )
      : errorShape(ErrorCodes.UNAVAILABLE, "The Gateway is busy; retry shortly", {
          details: { ...methodDetails, reason: "worker_queue" },
          retryable: true,
          retryAfterMs: 250,
        });
  }
  if (error.code === "timeout" && timing) {
    return errorShape(
      ErrorCodes.UNAVAILABLE,
      `The gateway is busy: ${timing.pool} work ran for ${formatBusySeconds(timing.runMs)} after waiting ${formatBusySeconds(timing.queuedMs)} and was stopped. Please try again.`,
      {
        retryable: true,
        retryAfterMs: 1_000,
        details: { ...methodDetails, reason: "worker_timeout", ...timing },
      },
    );
  }
  return undefined;
}

/**
 * A request handler failed because a worker queue, a worker deadline or the database was busy:
 * answer with a retryable error that says which. A database failure whose write may already
 * have landed is never offered as retryable here.
 */
export function resolveGatewayBusyError(error: unknown, method?: string): ErrorShape | undefined {
  if (isSqliteLockError(error) && !hasSqliteWorkerOutcomeUnknown(error)) {
    return errorShape(ErrorCodes.UNAVAILABLE, "The database is busy. Please try again.", {
      retryable: true,
      retryAfterMs: 1_000,
      details: { ...(method ? { method } : {}), reason: "database" },
    });
  }
  return resolveWorkerBusyError(error, method);
}
