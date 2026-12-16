import type { ChatItem } from "../../lib/chat/chat-types.ts";

/**
 * A busy refusal offers Retry and Cancel until someone answers it. The answer is a later notice in
 * the same transcript, so a failure whose run was already retried or cancelled stops offering them.
 */
export function projectFailedTurnResolutions(items: ChatItem[]): ChatItem[] {
  const resolved = new Set<string>();
  for (const item of items) {
    if (item.kind === "notice" && item.failedTurnResolution) {
      resolved.add(item.failedTurnResolution.runId);
    }
  }
  if (resolved.size === 0) {
    return items;
  }
  return items.map((item) => {
    if (item.kind !== "notice" || !item.runError?.retryable || !resolved.has(item.runError.runId)) {
      return item;
    }
    const { retryable: _retryable, ...runError } = item.runError;
    return { ...item, runError };
  });
}
