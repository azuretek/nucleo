import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  ErrorCodes,
  errorShape,
  validateChatFailedTurnParams,
  type ChatFailedTurnResult,
  type ErrorShape,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  appendSessionTranscriptReport,
  type SessionTranscriptWriteScope,
} from "../../config/sessions/session-accessor.js";
import { readSessionSubmittedInput } from "../../config/sessions/session-accessor.pending-inputs.js";
import { extractTextFromChatContent } from "../../shared/chat-content.js";
import { FAILED_TURN_RESOLUTION_TYPE } from "../../shared/run-failure-notice.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { prepareChatHistorySessionRead } from "./chat-history-session-read.js";
import { emitSessionsChanged } from "./session-change-event.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

const METHOD = "chat.failedTurn";
/** The failure notice a retryable turn carries. */
const RUN_FAILED_BEFORE_REPLY = "run-failed-before-reply";

export type FailedTurnAction = "retry" | "cancel";

/** Every retry of one failed turn uses this key, so chat.send runs it at most once. */
export function failedTurnRetryKey(runId: string): string {
  return `${runId}:retry`;
}

function readResolution(details: unknown, runId: string): FailedTurnAction | undefined {
  if (!isRecord(details) || details.runId !== runId) {
    return undefined;
  }
  return details.action === "retry" || details.action === "cancel" ? details.action : undefined;
}

/**
 * Retry or cancel a turn the Gateway was too busy to start. The answer is recorded once in the
 * transcript, against the current branch: the first retry or cancel wins, every later request
 * reads that answer, and a turn that has moved on (another failure, or an assistant reply for the
 * run) can no longer be resolved.
 */
export async function resolveFailedChatTurn(
  scope: SessionTranscriptWriteScope & { agentId: string; sessionKey: string; sessionId: string },
  runId: string,
  action: FailedTurnAction,
): Promise<{ ok: true; result: ChatFailedTurnResult } | { ok: false; error: ErrorShape }> {
  const submitted = await readSessionSubmittedInput(scope, `${runId}:user`);
  const message = submitted
    ? (extractTextFromChatContent(submitted.content, {
        joinWith: "\n",
        normalizeText: (text) => text,
      }) ?? "")
    : "";
  if (action === "retry" && !message.trim()) {
    return {
      ok: false,
      error: errorShape(
        ErrorCodes.INVALID_REQUEST,
        "This message has no text to resend. Send it again from the composer.",
      ),
    };
  }
  // Assigned inside the report selection; the cast keeps the union visible after it.
  let settled = "unavailable" as FailedTurnAction | "unavailable";
  const appended = await appendSessionTranscriptReport(scope, {
    kind: "custom",
    customTypes: [RUN_FAILED_BEFORE_REPLY, FAILED_TURN_RESOLUTION_TYPE],
    // A run that produced any assistant row may have had effects; it is never retried.
    suppressWhenAssistantRun: runId,
    selectReport: (latest) => {
      if (latest?.customType === FAILED_TURN_RESOLUTION_TYPE) {
        settled = readResolution(latest.details, runId) ?? "unavailable";
        return undefined;
      }
      if (
        latest?.customType !== RUN_FAILED_BEFORE_REPLY ||
        !isRecord(latest.details) ||
        latest.details.runId !== runId ||
        latest.details.retryable !== true
      ) {
        settled = "unavailable";
        return undefined;
      }
      settled = action;
      return {
        customType: FAILED_TURN_RESOLUTION_TYPE,
        content:
          action === "retry"
            ? "Retrying this message."
            : "This message was cancelled and will not run.",
        display: true,
        // The answer is bookkeeping for people; the model sees only the resent turn.
        excludeFromContext: true,
        details: {
          runId,
          action,
          ...(action === "retry" ? { retryIdempotencyKey: failedTurnRetryKey(runId) } : {}),
        },
      };
    },
  });
  if (!appended.ok) {
    return {
      ok: false,
      error: errorShape(
        ErrorCodes.UNAVAILABLE,
        `failed to record the answer: ${appended.error.code}`,
        { retryable: true },
      ),
    };
  }
  const outcome: FailedTurnAction | "unavailable" = settled;
  if (outcome === "unavailable") {
    return {
      ok: false,
      error: errorShape(
        ErrorCodes.INVALID_REQUEST,
        "This message can no longer be retried or cancelled. Send it again if you still need it.",
        { details: { reason: "failed-turn-unavailable" } },
      ),
    };
  }
  if (outcome !== action) {
    return {
      ok: false,
      error: errorShape(
        ErrorCodes.INVALID_REQUEST,
        outcome === "cancel"
          ? "This message was already cancelled."
          : "This message is already being retried.",
        { details: { reason: "failed-turn-resolved", action: outcome } },
      ),
    };
  }
  return {
    ok: true,
    result:
      outcome === "retry"
        ? { status: "retry", idempotencyKey: failedTurnRetryKey(runId), message }
        : { status: "cancelled" },
  };
}

export const chatFailedTurnHandlers: GatewayRequestHandlers = {
  [METHOD]: async ({
    params,
    respond,
    context,
    client,
    signal,
    sessionMutationAuthorization,
    sessionAccessAuthority,
  }) => {
    if (!assertValidParams(params, validateChatFailedTurnParams, METHOD, respond)) {
      return;
    }
    if (!sessionAccessAuthority) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.FORBIDDEN,
          "Retrying or cancelling a message requires session write access.",
        ),
      );
      return;
    }
    const target = sessionAccessAuthority.target;
    let selection: Awaited<ReturnType<typeof prepareChatHistorySessionRead>>;
    try {
      selection = await prepareChatHistorySessionRead({
        context,
        client,
        respond,
        signal,
        sessionMutationAuthorization,
        method: METHOD,
        sessionKey: params.sessionKey,
        agentIdOverride: params.agentId,
      });
      if (!selection) {
        return;
      }
      const { agentId, canonicalKey, storePath } = selection.selectedSession;
      if (
        agentId !== target.agentId ||
        canonicalKey !== target.sessionKey ||
        selection.entry?.sessionId !== target.sessionId
      ) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "The conversation changed before this message was retried or cancelled; reload and retry.",
          ),
        );
        return;
      }
      signal?.throwIfAborted();
      sessionAccessAuthority.assertCurrent();
      const outcome = await resolveFailedChatTurn(
        { agentId, sessionKey: canonicalKey, sessionId: target.sessionId, storePath },
        params.runId,
        params.action,
      );
      if (!outcome.ok) {
        respond(false, undefined, outcome.error);
        return;
      }
      emitSessionsChanged(
        context,
        {
          sessionKey: canonicalKey,
          sessionId: target.sessionId,
          agentId,
          reason: "chat.failed-turn",
        },
        { accessChanged: false },
      );
      respond(true, outcome.result);
    } catch (error) {
      if (error instanceof SessionMutationAuthorizationChangedError) {
        respond(false, undefined, error.error);
        return;
      }
      throw error;
    } finally {
      selection?.release();
    }
  },
};
