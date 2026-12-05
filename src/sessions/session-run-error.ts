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
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { redactSensitiveText } from "../logging/redact.js";
import {
  isWorkerBusyFailure,
  STATE_CONTENTION_SUMMARY,
  WORKER_BUSY_SUMMARY,
} from "./session-run-error-presentation.js";

const SESSION_RUN_ERROR_MAX_CHARS = 160;
const RUN_FAILED_BEFORE_REPLY_TRANSCRIPT_TYPE = "run-failed-before-reply";

function sanitizeSessionRunError(error: unknown): string {
  const text = renderUserFacingText(error, { errorContext: true }).replace(/\s+/g, " ").trim();
  return redactSensitiveText(text, { mode: "tools" });
}

/** The pool and queue/run split of a worker failure anywhere in the error's cause chain. */
export function readWorkerTaskFailureTiming(
  error: unknown,
): { pool: string; queuedMs: number; runMs: number } | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    if (
      current instanceof WorkerTaskError &&
      current.pool !== undefined &&
      current.queuedMs !== undefined &&
      current.runMs !== undefined
    ) {
      return { pool: current.pool, queuedMs: current.queuedMs, runMs: current.runMs };
    }
    current = current.cause;
  }
  return undefined;
}

/** Shared failure receipt; optional settlement joins the receipt's synchronous transaction. */
export async function recordGatewaySessionRunFailure(params: {
  target: SessionTranscriptWriteScope & { sessionId: string };
  runId: string;
  error: unknown;
  errorKind?: "state_contention" | "worker_busy";
  assertCommitAllowed?: () => void;
  settleStartupSession?: () => undefined;
}): Promise<void> {
  const { runId } = params;
  const error = truncateUtf16Safe(sanitizeSessionRunError(params.error), 512) || "unknown error";
  const workerTiming = readWorkerTaskFailureTiming(params.error);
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
            return undefined;
          }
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
