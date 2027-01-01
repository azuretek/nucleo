/**
 * sessions.changed reasons after which a client rereads the open transcript, because
 * accepted input custody changed. The publisher keeps a waiting settlement from being
 * replaced by a newer notice outside this set.
 */
export const SESSION_TRANSCRIPT_CHANGE_REASONS: ReadonlySet<string> = new Set([
  "send",
  "agent.run.started",
  "agent.input.queued",
  "agent.input.steering",
  "agent.input.queue-status",
  "agent.input.settled",
]);
