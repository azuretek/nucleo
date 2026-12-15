import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sliceUtf16Safe, truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { SessionRunStatus } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import { renderUserFacingText } from "../agents/embedded-agent-helpers/user-facing-text.js";
import {
  appendSessionTranscriptReport,
  type SessionTranscriptWriteScope,
} from "../config/sessions/session-accessor.js";
import { appendSessionTranscriptReportNative } from "../config/sessions/session-accessor.sqlite-transcript-reports.js";
import { withSessionTranscriptWriteAssertion } from "../config/sessions/transcript-write-context.js";
import { readWorkerTaskTimingText, type WorkerTaskTiming } from "../infra/worker-task-error.js";
import { redactSensitiveText } from "../logging/redact.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  findWorkerTaskError,
  isWorkerBusyFailure,
  STATE_CONTENTION_SUMMARY,
  WORKER_BUSY_SUMMARY,
} from "./session-run-error-presentation.js";

const log = createSubsystemLogger("sessions/run-failure");
const SESSION_RUN_ERROR_MAX_CHARS = 160;
const RUN_FAILED_BEFORE_REPLY_TRANSCRIPT_TYPE = "run-failed-before-reply";

function sanitizeSessionRunError(error: unknown): string {
  const text = renderUserFacingText(error, { errorContext: true }).replace(/\s+/g, " ").trim();
  return redactSensitiveText(text, { mode: "tools" });
}

/**
 * The pool and queue/run split of a worker failure anywhere in the error's cause chain. A
 * failure that reached here as text (lifecycle events carry errors as strings) is read from the
 * timing suffix its message carries.
 */
export function readWorkerTaskFailureTiming(error: unknown): WorkerTaskTiming | undefined {
  const worker = findWorkerTaskError(error);
  if (worker?.pool !== undefined && worker.queuedMs !== undefined && worker.runMs !== undefined) {
    return { pool: worker.pool, queuedMs: worker.queuedMs, runMs: worker.runMs };
  }
  if (typeof error === "string") {
    return readWorkerTaskTimingText(error);
  }
  return error instanceof Error ? readWorkerTaskTimingText(error.message) : undefined;
}

/**
 * The operator-facing reason for the log line. User-facing rendering rewrites a worker refusal as
 * provider copy ("The AI service is temporarily overloaded"), which hides the limit that was hit,
 * so the log keeps the worker's own message, redacted.
 */
function describeBusyFailureForLog(error: unknown): string {
  const worker = findWorkerTaskError(error);
  const text =
    worker?.message ??
    (typeof error === "string" ? error : error instanceof Error ? error.message : String(error));
  return truncateUtf16Safe(
    redactSensitiveText(text.replace(/\s+/g, " ").trim(), { mode: "tools" }),
    240,
  );
}

/** Which owner recorded a failed-run notice, so a busy refusal in the log names its path. */
export type SessionRunFailureSource =
  | "chat.send"
  | "session-lifecycle"
  | "subagent-registry"
  | "chat-restart-recovery"
  | "startup-session-migration";

/** Shared failure receipt; optional settlement joins the receipt's synchronous transaction. */
export async function recordGatewaySessionRunFailure(params: {
  target: SessionTranscriptWriteScope & { sessionId: string };
  runId: string;
  error: unknown;
  source: SessionRunFailureSource;
  errorKind?: "state_contention" | "worker_busy";
  assertCommitAllowed?: () => void;
  settleStartupSession?: () => undefined;
}): Promise<void> {
  const { runId } = params;
  const error = truncateUtf16Safe(sanitizeSessionRunError(params.error), 512) || "unknown error";
  const workerTiming = readWorkerTaskFailureTiming(params.error);
  let wroteNotice = false;
  // A busy server stopped the turn before the model ran: say so, and let the user retry it.
  const errorKind =
    params.errorKind ?? (isWorkerBusyFailure(params.error) ? "worker_busy" : undefined);
  const append = params.settleStartupSession
    ? appendSessionTranscriptReportNative
    : appendSessionTranscriptReport;
  const result = await withSessionTranscriptWriteAssertion(
    params.target,
    () => params.assertCommitAllowed?.(),
    () =>
      append(params.target, {
        kind: "custom",
        customTypes: [RUN_FAILED_BEFORE_REPLY_TRANSCRIPT_TYPE],
        suppressWhenAssistantRun: runId,
        selectReport: (latest) => {
          params.assertCommitAllowed?.();
          params.settleStartupSession?.();
          params.assertCommitAllowed?.();
          if (isRecord(latest?.details) && latest.details.runId === runId) {
            wroteNotice = false;
            return undefined;
          }
          wroteNotice = true;
          return {
            customType: RUN_FAILED_BEFORE_REPLY_TRANSCRIPT_TYPE,
            content:
              errorKind === "state_contention"
                ? STATE_CONTENTION_SUMMARY
                : errorKind === "worker_busy"
                  ? WORKER_BUSY_SUMMARY
                  : `This turn ended before a reply: ${error}`,
            display: true,
            details: {
              runId,
              error,
              ...(errorKind ? { errorKind } : {}),
              ...(errorKind === "worker_busy" ? { retryable: true } : {}),
              ...(workerTiming ? { worker: workerTiming } : {}),
            },
          };
        },
      }),
  );
  if (!result.ok) {
    throw new Error(`Failed run notice could not be appended: ${result.error.code}`);
  }
  if (wroteNotice && errorKind === "worker_busy") {
    // One line per busy refusal a user sees, whichever owner recorded it: the stored notice is a
    // generic summary, so this line is what names the pool, the limit that was hit and the path.
    log.warn(
      `session run busy source=${params.source} pool=${workerTiming?.pool ?? "unknown"}` +
        ` queuedMs=${workerTiming?.queuedMs ?? "unknown"} runMs=${workerTiming?.runMs ?? "unknown"}` +
        ` session=${params.target.sessionKey ?? "unknown"} runId=${runId}: ${describeBusyFailureForLog(params.error)}`,
    );
  }
}

export function resolveSessionRunError(
  outcome: { error?: string; errorKind?: unknown },
  status: SessionRunStatus,
): string | undefined {
  if (
    (status !== "failed" && status !== "timeout") ||
    typeof outcome.error !== "string" ||
    !outcome.error.trim()
  ) {
    return undefined;
  }
  if (outcome.errorKind === "state_contention") {
    return STATE_CONTENTION_SUMMARY;
  }
  if (isWorkerBusyFailure(outcome.error)) {
    return WORKER_BUSY_SUMMARY;
  }
  const error = sanitizeSessionRunError(outcome.error);
  if (error.length <= SESSION_RUN_ERROR_MAX_CHARS) {
    return error || undefined;
  }
  // Nested failure wrappers must leave room for the terminal diagnosis in session rows.
  const marker = " ... ";
  const headChars = Math.floor((SESSION_RUN_ERROR_MAX_CHARS - marker.length) / 3);
  const tailChars = SESSION_RUN_ERROR_MAX_CHARS - marker.length - headChars;
  return `${sliceUtf16Safe(error, 0, headChars).trimEnd()}${marker}${sliceUtf16Safe(error, -tailChars).trimStart()}`;
}
