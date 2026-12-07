import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import type { ChatHistoryHost } from "./chat-state-contract.ts";

/** A page away at least this long may have missed transcript events, so its chat catches up. */
export const CHAT_RESUME_CATCH_UP_AFTER_MS = 1_000;

type ChatResumeCatchUpOptions = {
  state: () => ChatHistoryHost | undefined;
  isPresented: () => boolean;
  document?: Pick<Document, "visibilityState">;
  now?: () => number;
  /** Runs after the page activation has had its chance to replace a dead socket. */
  schedule?: (run: () => void) => void;
};

/**
 * Returns a visibilitychange handler that catches the open chat up when the page returns.
 * A socket that needs a wake reconnect is left to the reconnect, whose startup read catches up
 * on its own. This covers the cases nothing else does: a socket that stayed open while the
 * page was not running and missed what was written, and a read that failed busy before the
 * page went away. The read goes through the delta cursor, so an up-to-date chat costs one
 * small answer.
 */
export function createChatResumeCatchUp(options: ChatResumeCatchUpOptions): () => void {
  const doc = options.document ?? document;
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? ((run: () => void) => void setTimeout(run, 0));
  let hiddenAt: number | null = doc.visibilityState === "hidden" ? now() : null;
  return () => {
    if (doc.visibilityState === "hidden") {
      hiddenAt ??= now();
      return;
    }
    const since = hiddenAt;
    hiddenAt = null;
    if (since === null || now() - since < CHAT_RESUME_CATCH_UP_AFTER_MS) {
      return;
    }
    schedule(() => {
      const state = options.state();
      if (
        !state ||
        doc.visibilityState === "hidden" ||
        !options.isPresented() ||
        !state.connected ||
        !state.client ||
        state.client.needsWakeReconnect
      ) {
        return;
      }
      const load = getChatHistoryLoadState(state);
      if (load.phase === "in-flight" || load.phase === "pending-connection") {
        return;
      }
      void loadChatHistory(state, { startup: true, deferBranches: true }).finally(() =>
        state.requestUpdate?.(),
      );
    });
  };
}
