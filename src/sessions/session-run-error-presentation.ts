import { isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";

/** What the user sees when a turn could not start because the server was busy. */
export const WORKER_BUSY_SUMMARY =
  "This message did not run because the server was too busy to start it. It is saved: retry it or cancel it.";

const WORKER_BUSY_TEXT =
  /\bworker task (?:timed out|did not start in time|waited too long to start|capacity reached)\b|\bThe gateway is busy\b/;

/**
 * A worker queue, a worker deadline or the gateway start queue stopped the turn before the model
 * ran. Lifecycle events carry the error as text, so the text is matched as well as the type.
 */
export function isWorkerBusyFailure(error: unknown): boolean {
  if (typeof error === "string") {
    return WORKER_BUSY_TEXT.test(error);
  }
  const worker = findWorkerTaskError(error);
  return worker !== undefined && worker.code !== "failed";
}

/**
 * The first worker failure inside an error: a failed turn or a cleanup error beside the cause keeps
 * it in a cause chain or an aggregate. The walk is bounded so a cyclic graph cannot hang it.
 */
export function findWorkerTaskError(error: unknown): WorkerTaskError | undefined {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  while (pending.length > 0 && seen.size < 16) {
    const current = pending.shift();
    if (!(current instanceof Error) || seen.has(current)) {
      continue;
    }
    seen.add(current);
    if (current instanceof WorkerTaskError) {
      return current;
    }
    pending.push(current.cause);
    if (current instanceof AggregateError) {
      pending.push(...current.errors);
    }
  }
  return undefined;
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
