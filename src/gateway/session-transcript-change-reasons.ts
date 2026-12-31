/**
 * sessions.changed reasons after which a client rereads the open transcript, because
 * accepted input custody changed. The publisher never lets a newer notice of another
 * kind replace one of them while it waits to be published.
 */
export const SESSION_TRANSCRIPT_CHANGE_REASONS: ReadonlySet<string> = new Set([
  "send",
  "agent.run.started",
  "agent.input.queued",
  "agent.input.steering",
  "agent.input.queue-status",
  "agent.input.settled",
]);
