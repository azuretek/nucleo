import type { ChatHistoryRetryStatus, ChatRequestSlowness } from "./chat-history-retry.ts";
import { getChatHistoryLoadState, readChatHistoryRetryStatus } from "./chat-history-state.ts";
import type { ChatState } from "./chat-state-contract.ts";

/** What the open chat is doing with the Gateway, so one line can say it. */
export type ChatSyncStatus =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "catching-up"; connected: boolean }
  | ({ kind: "busy" } & ChatHistoryRetryStatus)
  | { kind: "failed"; message: string; slowness?: ChatRequestSlowness };

/**
 * Reads the open chat's history load as one status. A startup read (the first draw, a reconnect
 * or a return to the page) or a read waiting for the connection or the page, with messages
 * already on screen, is catching up; a read the Gateway or the network made slow is busy with
 * its cause until it settles; a failed read keeps its cause; anything else shows nothing, so an
 * ordinary refresh does not flash.
 */
export function resolveChatSyncStatus(params: {
  state: ChatState;
  sessionKey: string;
  transcriptEmpty: boolean;
}): ChatSyncStatus {
  const { state } = params;
  // The load is read first so a rendering owner tracks its phase.
  const load = getChatHistoryLoadState(state);
  if (
    load.phase === "idle" ||
    load.phase === "committed" ||
    load.sessionKey !== params.sessionKey
  ) {
    return { kind: "idle" };
  }
  if (load.phase === "failed") {
    return {
      kind: "failed",
      message: load.message,
      ...(load.slowness ? { slowness: load.slowness } : {}),
    };
  }
  const retry = load.phase === "in-flight" ? readChatHistoryRetryStatus(state) : undefined;
  if (retry) {
    return { kind: "busy", ...retry };
  }
  const catchingUp =
    load.phase === "pending-connection" ||
    load.phase === "pending-presentation" ||
    load.startup ||
    load.refresh?.startup === true;
  if (!catchingUp) {
    return { kind: "idle" };
  }
  return params.transcriptEmpty
    ? { kind: "loading" }
    : { kind: "catching-up", connected: state.connected };
}
