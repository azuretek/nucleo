import type { ApplicationContext } from "../../app/context-types.ts";
import { navigateMarkdownSession } from "../../components/markdown-session-links.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import { t } from "../reactive/i18n.ts";
import { showToast } from "../toast.ts";

registerChatMessageMetadataEnglish();

export async function openAutomationItem(
  context: ApplicationContext,
  ref: string,
): Promise<boolean> {
  const client = context.gateway.snapshot.client;
  try {
    if (!client) {
      throw new Error("not connected");
    }
    const opened = await client.request<{ agentId: string; sessionKey: string }>(
      "cron.items.open",
      { ref },
    );
    navigateMarkdownSession(context, { sessionKey: opened.sessionKey, agentId: opened.agentId });
    return true;
  } catch (error) {
    const retryable = (error as { retryable?: unknown } | null)?.retryable === true;
    showToast({
      severity: "error",
      message: t(
        retryable
          ? "chat.messages.automationItem.tooMany"
          : "chat.messages.automationItem.unavailable",
      ),
    });
    return false;
  }
}
