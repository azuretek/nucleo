import type { ChatHistoryRetryStatus, ChatRequestSlowCause } from "./chat-history-retry.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";

/** What the open chat is doing with the gateway, so one indicator can say it. */
export type ChatSyncStatus =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "catching-up"; connected: boolean }
  | ({ kind: "busy" } & ChatHistoryRetryStatus)
  | { kind: "failed"; cause?: ChatRequestSlowCause; message: string };

/**
 * Reads the history load of one chat as a single status. A startup read (the first draw, a
 * reconnect or a return to the page) with messages already on screen is catching up; a read
 * the gateway answered busy is busy with its cause until it settles; nothing else shows.
 */
export function resolveChatSyncStatus(params: {
  owner: object;
  sessionKey: string;
  connected: boolean;
  transcriptEmpty: boolean;
}): ChatSyncStatus {
  const requests = chatHistoryRequests(params.owner);
  const load = requests.historyLoad;
  if (load.phase === "idle" || load.sessionKey !== params.sessionKey) {
    return { kind: "idle" };
  }
  if (requests.historyRetry && load.phase === "in-flight") {
    return { kind: "busy", ...requests.historyRetry };
  }
  if (load.phase === "failed") {
    return {
      kind: "failed",
      message: load.message,
      ...(load.cause ? { cause: load.cause } : {}),
    };
  }
  if (load.phase === "pending-connection" || (load.phase === "in-flight" && load.startup)) {
    return params.transcriptEmpty
      ? { kind: "loading" }
      : { kind: "catching-up", connected: params.connected };
  }
  return { kind: "idle" };
}
