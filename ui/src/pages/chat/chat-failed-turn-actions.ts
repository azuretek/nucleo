import type { ChatFailedTurnResult } from "../../../../packages/gateway-protocol/src/schema/logs-chat.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { setChatError } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { requestChatSend } from "./chat-send-request.ts";
import type { ChatHistoryHost } from "./chat-state-contract.ts";
import type { FailedTurnAction } from "./components/chat-failed-turn.ts";

/**
 * Retry or cancel a turn the server was too busy to start. The gateway records the first answer
 * and gives every retry the same idempotency key, so pressing Retry twice, or on two devices,
 * still runs the turn once.
 */
export async function resolveFailedChatTurn(
  state: ChatHistoryHost,
  runId: string,
  action: FailedTurnAction,
): Promise<void> {
  const client = state.client;
  if (!client || !state.connected) {
    return;
  }
  try {
    const result = await client.request<ChatFailedTurnResult>("chat.failedTurn", {
      sessionKey: state.sessionKey,
      runId,
      action,
    });
    if (result.status === "retry") {
      await requestChatSend(state, { message: result.message, runId: result.idempotencyKey });
    }
    setChatError(state, null);
  } catch (error) {
    setChatError(state, formatUiError(error));
  }
  void loadChatHistory(state);
}
