/**
 * sessions.changed reasons that mean the session's transcript changed. A client
 * rereads the open transcript on these, so the publisher never lets a newer
 * notice of another kind replace one of them while it waits to be published.
 */
export const SESSION_TRANSCRIPT_CHANGE_REASONS: ReadonlySet<string> = new Set([
  "send",
  "agent.run.started",
  "agent.input.settled",
  "chat.dispatch-error",
]);
