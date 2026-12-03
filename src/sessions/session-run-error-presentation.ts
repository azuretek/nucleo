import { isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";

/** What the user sees when a turn could not start because the server was busy. */
export const WORKER_BUSY_SUMMARY =
  "This message did not run because the server was too busy to start it. It is saved: retry it or cancel it.";

const WORKER_BUSY_TEXT =
  /\bworker task (?:timed out|did not start in time|capacity reached)\b|\bThe gateway is busy\b/;

/**
 * A worker queue, a worker deadline or the gateway start queue stopped the turn before the model
 * ran. Lifecycle events carry the error as text, so the text is matched as well as the type.
 */
export function isWorkerBusyFailure(error: unknown): boolean {
  if (error instanceof WorkerTaskError) {
    return error.code !== "failed";
  }
  return typeof error === "string" && WORKER_BUSY_TEXT.test(error);
}

export const STATE_CONTENTION_SUMMARY =
  "The turn was interrupted while the server was busy. Check its status before trying again.";

export const STATE_CONTENTION_DIAGNOSTIC =
  "SQLite transaction admission remained busy. Execution may have occurred; check the recorded outcome before resending.";

/** Presentation is not replay authority. Only the direct typed failure is classified. */
export function resolveStateContentionPresentation(error: unknown) {
  return isSqliteLockError(error)
    ? {
        errorKind: "state_contention" as const,
        errorMessage: `${STATE_CONTENTION_SUMMARY}\n\n${STATE_CONTENTION_DIAGNOSTIC}`,
      }
    : undefined;
}
