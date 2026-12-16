import { SupersededHistoryReadError } from "../config/sessions/session-history-read-sharing.js";
import { isSessionTranscriptProjectionUnavailableError } from "../config/sessions/session-transcript-projection-error.js";
import { isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";
import { hasSqliteWorkerOutcomeUnknown } from "../infra/sqlite-worker-contract.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import {
  formatBusySeconds,
  isAdmissionRefusal,
  readWorkerTaskTiming,
} from "./gateway-busy-error.js";

/** Why a history read did not finish, so a client can say what is slow and offer Retry. */
export type SessionHistoryUnavailableReason =
  | "worker_queue"
  | "worker_timeout"
  | "database"
  | "superseded";

export type SessionHistoryUnavailable = {
  message: string;
  retryable: boolean;
  /** Present when the gateway knows where the time went. */
  details?: {
    reason: SessionHistoryUnavailableReason;
    pool?: string;
    queuedMs?: number;
    runMs?: number;
  };
};

/** Maps a history read failure to the answer a client shows; undefined leaves it to the caller. */
export function resolveSessionHistoryUnavailable(
  error: unknown,
): SessionHistoryUnavailable | undefined {
  if (isSessionTranscriptProjectionUnavailableError(error)) {
    return {
      message:
        error.reason === "window-changed"
          ? "session history window changed; reload the conversation"
          : "session history is rebuilding; retry shortly",
      retryable: true,
    };
  }
  if (error instanceof SupersededHistoryReadError) {
    // The client already asked again; a retry of this read would only queue behind its own.
    return { message: error.message, retryable: false, details: { reason: "superseded" } };
  }
  if (isSqliteLockError(error) && !hasSqliteWorkerOutcomeUnknown(error)) {
    return {
      message: "the session database is busy; try again",
      retryable: true,
      details: { reason: "database" },
    };
  }
  if (!(error instanceof WorkerTaskError)) {
    return undefined;
  }
  const timing = readWorkerTaskTiming(error);
  switch (error.code) {
    case "overloaded":
      return timing
        ? {
            message: isAdmissionRefusal(timing)
              ? `session history is busy: ${timing.pool} is full and did not accept the read; try again`
              : `session history is busy: the read waited ${formatBusySeconds(timing.queuedMs)} behind other reads and did not start; try again`,
            retryable: true,
            details: { reason: "worker_queue", ...timing },
          }
        : { message: "session history is busy; retry shortly", retryable: true };
    case "unavailable":
      return {
        message: "session history is temporarily unavailable; retry shortly",
        retryable: true,
      };
    case "timeout":
      return timing
        ? {
            message: `session history read ran for ${formatBusySeconds(timing.runMs)} after waiting ${formatBusySeconds(timing.queuedMs)} and was stopped; try again`,
            retryable: true,
            details: { reason: "worker_timeout", ...timing },
          }
        : { message: "session history read timed out; retry shortly", retryable: true };
    default:
      return undefined;
  }
}

/** The message alone, for callers that only show text. */
export function resolveSessionHistoryUnavailableMessage(error: unknown): string | undefined {
  return resolveSessionHistoryUnavailable(error)?.message;
}
