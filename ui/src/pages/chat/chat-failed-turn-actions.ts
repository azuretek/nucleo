import type { ChatFailedTurnResult } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { FailedTurnResolution } from "../../../../src/shared/run-failure-notice.js";
import { formatUiError } from "../../lib/format-error.ts";
import { setChatError } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { requestChatSend } from "./chat-send-request.ts";
import type { ChatHistoryHost } from "./chat-state-contract.ts";

export type FailedTurnAction = FailedTurnResolution["action"];

/**
 * Retry or cancel a turn the Gateway was too busy to start. The Gateway records the first answer
 * and gives every retry the same idempotency key, so pressing Retry twice, or on two devices,
 * still runs the turn once.
 */
export async function resolveFailedChatTurn(
  state: ChatHost & ChatHistoryHost,
  runId: string,
  action: FailedTurnAction,
): Promise<void> {
  const client = state.client;
  if (!client || !state.connected) {
    return;
  }
  const sessionKey = state.sessionKey;
  try {
    const result = await client.request<ChatFailedTurnResult>("chat.failedTurn", {
      sessionKey,
      runId,
      action,
    });
    if (result.status === "retry" && state.sessionKey === sessionKey) {
      await requestChatSend(state, {
        message: result.message,
        runId: result.idempotencyKey,
        sessionKey,
      });
    }
    setChatError(state, null);
  } catch (error) {
    setChatError(state, formatUiError(error));
  }
  if (state.sessionKey === sessionKey) {
    void loadChatHistory(state);
  }
}
