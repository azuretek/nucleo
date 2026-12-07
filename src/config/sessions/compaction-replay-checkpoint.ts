import type { AssistantMessage, ProviderReplayState } from "@openclaw/llm-core";

// Session storage only needs to recognise and drop prefix-bound compaction checkpoints. Importing
// these from the provider transports would load every provider SDK into each session worker
// isolate, so the check lives here and a test pins it to the transport's definition.
const COMPACTION_REPLAY_CHECKPOINT_TYPES: ReadonlySet<unknown> = new Set([
  "anthropic-compaction",
  "openai-responses-compaction",
  "openai-responses-retained-compaction",
]);

export function isCompactionReplayCheckpoint(replay: unknown): replay is ProviderReplayState {
  const type =
    replay && typeof replay === "object" ? (replay as { type?: unknown }).type : undefined;
  return COMPACTION_REPLAY_CHECKPOINT_TYPES.has(type);
}

/** Strip prefix-bound checkpoints after local history rewrites. */
export function stripCompactionReplayCheckpoint(message: AssistantMessage): AssistantMessage {
  if (!isCompactionReplayCheckpoint(message.providerReplay)) {
    return message;
  }
  const replaySafeMessage = { ...message };
  delete replaySafeMessage.providerReplay;
  return replaySafeMessage;
}
