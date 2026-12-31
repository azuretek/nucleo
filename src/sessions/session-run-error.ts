import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { temporaryAuthorizationFailureKind } from "../../packages/agent-core/src/errors.js";
import {
  appendProviderErrorDetail,
  renderAssistantRequestFailureCopy,
  renderRecordedAssistantFailureCopy,
} from "../agents/failover/assistant-request-failure-copy.js";
import { TEMPORARY_AUTHORIZATION_COPY } from "../agents/failover/temporary-authorization-copy.js";
import { renderCodexAppServerFailureCopy } from "../agents/failover/user-copy.js";
import { isHostMissingReplyNoticeText } from "../agents/reply-completion.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  appendSessionTranscriptReport,
  type SessionTranscriptWriteScope,
} from "../config/sessions/session-accessor.js";
import type { CustomMessageReportAppend } from "../config/sessions/session-accessor.sqlite-transcript-reports.types.js";
import type { SessionEntryCurrentCheck } from "../config/sessions/session-entry-current.types.js";
import { withSessionTranscriptWriteAssertion } from "../config/sessions/transcript-write-context.js";
import { classifyGatewayStorageFailure } from "../infra/sqlite-error-diagnostics.js";
import {
  readWorkerTaskTimingText,
  WorkerTaskError,
  type WorkerTaskTiming,
} from "../infra/worker-task-pool.js";
import { redactSensitiveText } from "../logging/redact.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  formatProviderCyberPolicyText,
  isProviderRefusalNoticeText,
  PROVIDER_CYBER_POLICY_NOTICE,
} from "../shared/assistant-error-format.js";
import {
  ERROR_DETAILS_SEPARATOR,
  isProviderErrorDetailsEnabled,
  renderProviderErrorWithoutDetails,
  stripProviderErrorDetails,
} from "../shared/provider-run-failure-presentation.js";
import {
  HARNESS_UPDATE_REQUIRED_CODE,
  readRunFailureCause,
  RUN_FAILURE_FALLBACK_SUMMARY,
} from "../shared/run-failure-notice.js";
import { isSkillReadRecoveryMessage } from "../skills/skill-read-error.js";
import { sanitizeSessionRunError, truncateSessionRunError } from "./session-run-error-format.js";
import {
  isWorkerBusyFailureText,
  projectSessionRunFailurePresentation,
  renderManagedWorktreeFailureCopy,
  STATE_CONTENTION_SUMMARY,
  WORKER_BUSY_SUMMARY,
} from "./session-run-error-presentation.js";

const log = createSubsystemLogger("sessions/run-failure");
const RUN_FAILED_BEFORE_REPLY_TRANSCRIPT_TYPE = "run-failed-before-reply";

/** Which owner recorded a failed-run notice, so a busy refusal in the log names its path. */
export type SessionRunFailureSource =
  | "chat.send"
  | "session-lifecycle"
  | "subagent-registry"
  | "followup-runner"
  | "agent-turn-source-admission"
  | "restart-resume";

/**
 * A worker queue, a worker deadline or the Gateway start queue stopped the turn before the model
 * ran. Lifecycle events carry the error as text, so the text is matched as well as the type.
 */
export function isWorkerBusyFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    if (current instanceof WorkerTaskError) {
      return current.code !== "failed";
    }
    current = current.cause;
  }
  return typeof error === "string" && isWorkerBusyFailureText(error);
}

type GatewaySessionRunFailure = {
  target: SessionTranscriptWriteScope & { sessionId: string };
  runId: string;
  error: unknown;
  source: SessionRunFailureSource;
  errorKind?: "state_contention" | "worker_busy";
  sessionRefreshRequired?: true;
  suppressErrorNotice?: boolean;
  notice?: string;
  summaryAsTitle?: true;
  desktopNotice?: string;
  errorObservation?: unknown;
  assertCommitAllowed?: () => void;
  sessionEntryCurrent?: SessionEntryCurrentCheck;
};

/**
 * The first worker failure inside an error: a failed turn or a cleanup error beside the cause keeps
 * it in a cause chain or an aggregate. The walk is bounded so a cyclic graph cannot hang it.
 */
function findWorkerTaskError(error: unknown): WorkerTaskError | undefined {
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

const BUSY_REFUSAL_TEXT =
  /\bworker task (?:timed out|did not start in time|capacity reached)\b|\bThe (?:gateway|server) is busy\b/i;

/**
 * A worker queue, a worker deadline or the gateway start queue refused the work. Lifecycle events
 * carry the error as text, so the text is matched as well as the type.
 */
function isBusyRefusal(error: unknown): boolean {
  const worker = findWorkerTaskError(error);
  if (worker) {
    return worker.code !== "failed";
  }
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  return BUSY_REFUSAL_TEXT.test(text);
}

/**
 * The operator-facing reason for the log line. User-facing rendering rewrites a worker refusal as
 * generic copy, which hides the limit that was hit, so the log keeps the worker's own message,
 * redacted.
 */
function describeBusyRefusalForLog(error: unknown): string {
  const worker = findWorkerTaskError(error);
  const text =
    worker?.message ??
    (typeof error === "string" ? error : error instanceof Error ? error.message : String(error));
  return truncateSessionRunError(
    redactSensitiveText(text.replace(/\s+/g, " ").trim(), { mode: "tools" }),
    240,
  );
}

export async function recordGatewaySessionRunFailure(
  params: GatewaySessionRunFailure,
): Promise<void> {
  const { runId } = params;
  const workerTiming = readWorkerTaskFailureTiming(params.error);
  let wroteNotice = false;
  const storageFailure = classifyGatewayStorageFailure(params.error);
  const observation = isRecord(params.errorObservation) ? params.errorObservation : undefined;
  const keepProviderDetails = isProviderErrorDetailsEnabled(
    getRuntimeConfigSnapshot() ?? undefined,
    "history",
  );
  const cause = readRunFailureCause(params.errorObservation);
  const sanitized =
    sanitizeSessionRunError(
      keepProviderDetails
        ? params.error
        : cause
          ? renderProviderErrorWithoutDetails(formatErrorMessage(params.error), observation)
          : stripProviderErrorDetails(formatErrorMessage(params.error)),
    ) || "unknown error";
  const cyberPolicyNotice =
    formatProviderCyberPolicyText(observation?.providerErrorCode) ??
    (sanitized === PROVIDER_CYBER_POLICY_NOTICE ? sanitized : undefined);
  const error = truncateSessionRunError(sanitized, 512);
  // A busy Gateway stopped the turn before the model ran: say so, and let the user retry it.
  const errorKind =
    params.errorKind ??
    (!params.notice && isWorkerBusyFailure(params.error) ? "worker_busy" : undefined);
  const authKind =
    temporaryAuthorizationFailureKind(observation?.providerErrorCode) ??
    observation?.providerRuntimeFailureKind;
  const authNotice =
    authKind === "auth_unavailable" || authKind === "refresh_contention"
      ? TEMPORARY_AUTHORIZATION_COPY[authKind]
      : undefined;
  let content =
    errorKind === "state_contention"
      ? STATE_CONTENTION_SUMMARY
      : errorKind === "worker_busy"
        ? WORKER_BUSY_SUMMARY
        : (params.notice ??
          renderAssistantRequestFailureCopy({ storageFailure }) ??
          renderManagedWorktreeFailureCopy(sanitized) ??
          cyberPolicyNotice ??
          (observation?.providerErrorCode === HARNESS_UPDATE_REQUIRED_CODE ||
          cause?.code === HARNESS_UPDATE_REQUIRED_CODE
            ? sanitized
            : undefined) ??
          renderCodexAppServerFailureCopy(sanitized) ??
          (isProviderRefusalNoticeText(sanitized)
            ? `Your request couldn't be completed: ${sanitized}`
            : undefined) ??
          (isHostMissingReplyNoticeText(sanitized) ? sanitized : undefined) ??
          (isSkillReadRecoveryMessage(sanitized.replace(/^⚠️ /u, "")) ? sanitized : undefined) ??
          authNotice ??
          renderRecordedAssistantFailureCopy(
            {
              errorMessage: sanitized,
              observedFailure: observation
                ? { code: observation.providerErrorCode, reason: observation.failoverReason }
                : undefined,
            },
            { includeRawFormatDetails: false },
          ) ??
          RUN_FAILURE_FALLBACK_SUMMARY);
  if (keepProviderDetails && !params.notice) {
    const detail = formatErrorMessage(params.error).split(ERROR_DETAILS_SEPARATOR)[1];
    content = appendProviderErrorDetail(content, detail, "timeout");
  }
  if (!keepProviderDetails) {
    content = stripProviderErrorDetails(content);
  }
  if (content === authNotice && cause?.failoverReason === "auth") {
    delete cause.failoverReason;
  }
  // A missing answer is not a failure: its own sentence is the card's title, as on channels.
  const summaryAsTitle =
    params.summaryAsTitle ||
    content === authNotice ||
    isHostMissingReplyNoticeText(content) ||
    (cyberPolicyNotice && !params.notice && !errorKind);
  // State contention already records a typed category. Persist only safe copy for
  // observations whose original diagnostics do not belong on the receipt.
  const names =
    cause?.failoverReason === "rate_limit" && cause.rateLimitResetAt === undefined
      ? await import("../agents/failure-display-names.js").then(({ resolveFailureDisplayNames }) =>
          resolveFailureDisplayNames({
            cfg: undefined,
            provider: cause.provider,
            model: cause.model,
          }),
        )
      : undefined;
  const presentation = !errorKind
    ? projectSessionRunFailurePresentation({
        summary: content,
        summaryAsTitle: Boolean(summaryAsTitle),
        sessionRefreshRequired: params.sessionRefreshRequired,
        observation: params.errorObservation,
        names,
      })
    : undefined;
  const report: CustomMessageReportAppend = {
    customType: RUN_FAILED_BEFORE_REPLY_TRANSCRIPT_TYPE,
    content,
    display: params.suppressErrorNotice !== true,
    excludeFromContext: true,
    details: {
      runId,
      error,
      ...(summaryAsTitle ? { summaryAsTitle: true } : {}),
      ...(presentation ? { presentation } : {}),
      ...(params.desktopNotice && errorKind !== "worker_busy"
        ? {
            desktopNotice: keepProviderDetails
              ? params.desktopNotice
              : stripProviderErrorDetails(params.desktopNotice),
          }
        : {}),
      ...(errorKind ? { errorKind } : {}),
      ...(errorKind === "worker_busy" ? { retryable: true } : {}),
      ...(cause ? { cause } : {}),
      ...(workerTiming ? { worker: workerTiming } : {}),
    },
  };
  const result = await withSessionTranscriptWriteAssertion(
    params.target,
    () => params.assertCommitAllowed?.(),
    () =>
      appendSessionTranscriptReport(
        params.target,
        {
          kind: "custom",
          customTypes: [RUN_FAILED_BEFORE_REPLY_TRANSCRIPT_TYPE],
          selectReport: (latest) => {
            params.assertCommitAllowed?.();
            wroteNotice = !(isRecord(latest?.details) && latest.details.runId === runId);
            return wroteNotice ? report : undefined;
          },
        },
        { sessionEntryCurrent: params.sessionEntryCurrent },
      ),
  );
  if (!result.ok) {
    throw new Error(`Failed run notice could not be appended: ${result.error.code}`);
  }
  if (wroteNotice && isBusyRefusal(params.error)) {
    // One line per busy refusal a user sees, whichever owner recorded it: the stored notice is
    // generic copy, so this line is what names the pool, the limit that was hit and the path.
    log.warn(
      `session run busy source=${params.source} pool=${workerTiming?.pool ?? "unknown"}` +
        ` queuedMs=${workerTiming?.queuedMs ?? "unknown"} runMs=${workerTiming?.runMs ?? "unknown"}` +
        ` session=${params.target.sessionKey ?? "unknown"} runId=${runId}: ${describeBusyRefusalForLog(params.error)}`,
    );
  }
}
