import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  type ChatFailedTurnParams,
  type ChatFailedTurnResult,
  ErrorCodes,
  errorShape,
} from "../../../packages/gateway-protocol/src/index.js";
import { appendSessionTranscriptReport } from "../../config/sessions/session-accessor.js";
import { readSessionSubmittedInput } from "../../config/sessions/session-accessor.pending-inputs.js";
import { extractTextFromChatContent } from "../../shared/chat-content.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { loadSessionEntry } from "../session-utils.js";
import type { GatewayRequestContext, RespondFn } from "./types.js";

/** The failure notice a retryable turn carries, and the one answer that settles it. */
const RUN_FAILED_BEFORE_REPLY = "run-failed-before-reply";
export const RUN_FAILED_RESOLUTION = "run-failed-resolution";

/** Every retry of one failed turn uses this key, so chat.send runs it at most once. */
export function failedTurnRetryKey(runId: string): string {
  return `${runId}:retry`;
}

type Resolution = { action: "retry" | "cancel" };

function readResolution(details: unknown, runId: string): Resolution | undefined {
  if (!isRecord(details) || details.runId !== runId) {
    return undefined;
  }
  return details.action === "retry" || details.action === "cancel"
    ? { action: details.action }
    : undefined;
}

/**
 * Retry or cancel a turn that failed before the model ran. The answer is recorded once in the
 * transcript, against the current branch: the first retry or cancel wins, every later request
 * reads that answer, and a turn that has moved on (another failure, or an assistant reply for
 * the run) can no longer be resolved.
 */
export async function handleChatFailedTurn(params: {
  request: ChatFailedTurnParams;
  respond: RespondFn;
  context: Pick<GatewayRequestContext, "getRuntimeConfig">;
}): Promise<void> {
  const { request, respond } = params;
  const cfg = params.context.getRuntimeConfig();
  const requestedAgent = resolveRequestedSessionAgentId(
    cfg,
    request.sessionKey,
    normalizeOptionalString(request.agentId),
  );
  if (!requestedAgent.ok) {
    respond(false, undefined, requestedAgent.error);
    return;
  }
  const { agentId, storePath, entry, canonicalKey } = loadSessionEntry(
    request.sessionKey,
    { agentId: requestedAgent.agentId },
    cfg,
  );
  const sessionId = entry?.sessionId;
  if (!sessionId || !storePath) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "session not found"));
    return;
  }
  const scope = { agentId, sessionId, sessionKey: canonicalKey, storePath };
  const submitted = readSessionSubmittedInput(scope, `${request.runId}:user`);
  const message = submitted
    ? (extractTextFromChatContent(submitted.content, {
        joinWith: "\n",
        normalizeText: (text) => text,
      }) ?? "")
    : "";
  if (request.action === "retry" && !message.trim()) {
    respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        "This message has no text to resend. Send it again from the composer.",
      ),
    );
    return;
  }
  // Assigned inside the report selection; the cast keeps the union visible after it.
  let settled = "unavailable" as Resolution | "unavailable";
  const appended = await appendSessionTranscriptReport(scope, {
    kind: "custom",
    customTypes: [RUN_FAILED_BEFORE_REPLY, RUN_FAILED_RESOLUTION],
    // A run that produced any assistant row may have had effects; it is never retried.
    suppressWhenAssistantRun: request.runId,
    selectReport: (latest) => {
      if (latest?.customType === RUN_FAILED_RESOLUTION) {
        settled = readResolution(latest.details, request.runId) ?? "unavailable";
        return undefined;
      }
      if (
        latest?.customType !== RUN_FAILED_BEFORE_REPLY ||
        !isRecord(latest.details) ||
        latest.details.runId !== request.runId ||
        latest.details.retryable !== true
      ) {
        settled = "unavailable";
        return undefined;
      }
      settled = { action: request.action };
      return {
        customType: RUN_FAILED_RESOLUTION,
        content:
          request.action === "retry"
            ? "Retrying this message."
            : "This message was cancelled and will not run.",
        display: true,
        details: {
          runId: request.runId,
          action: request.action,
          ...(request.action === "retry"
            ? { retryIdempotencyKey: failedTurnRetryKey(request.runId) }
            : {}),
        },
      };
    },
  });
  if (!appended.ok) {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, `failed to record the answer: ${appended.error.code}`, {
        retryable: true,
      }),
    );
    return;
  }
  const outcome: Resolution | "unavailable" = settled;
  if (outcome === "unavailable") {
    respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        "This message can no longer be retried or cancelled. Send it again if you still need it.",
        { details: { reason: "failed-turn-unavailable" } },
      ),
    );
    return;
  }
  if (outcome.action !== request.action) {
    respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        outcome.action === "cancel"
          ? "This message was already cancelled."
          : "This message is already being retried.",
        { details: { reason: "failed-turn-resolved", action: outcome.action } },
      ),
    );
    return;
  }
  const result: ChatFailedTurnResult =
    outcome.action === "retry"
      ? { status: "retry", idempotencyKey: failedTurnRetryKey(request.runId), message }
      : { status: "cancelled" };
  respond(true, result);
}
