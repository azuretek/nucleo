import { readChatThreadMessageIdentity } from "../../lib/chat/history-message-identity.ts";
import { persistedMessageEntryId } from "./chat-thread-item-identity.ts";

/** The query parameter an agent-reply notification uses to name the run whose reply it opens. */
export const CHAT_RUN_ANCHOR_PARAM = "run";

/** The saved entry of the run's last assistant message, the reply a notification announced. */
export function findRunReplyMessageId(messages: readonly unknown[], runId: string): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const identity = readChatThreadMessageIdentity(message);
    if (identity?.role === "assistant" && identity.runId === runId) {
      const id = persistedMessageEntryId(message);
      if (id) {
        return id;
      }
    }
  }
  return null;
}
