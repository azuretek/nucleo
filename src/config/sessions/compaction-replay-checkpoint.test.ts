import {
  isCompactionReplayCheckpoint as transportIsCheckpoint,
  stripCompactionReplayCheckpoint as transportStrip,
} from "@openclaw/ai/transports";
import type { AssistantMessage } from "@openclaw/llm-core";
import { describe, expect, it } from "vitest";
import {
  isCompactionReplayCheckpoint,
  stripCompactionReplayCheckpoint,
} from "./compaction-replay-checkpoint.js";

const replays: unknown[] = [
  undefined,
  null,
  "anthropic-compaction",
  {},
  { type: "anthropic-compaction" },
  { type: "openai-responses-compaction", replayIndex: 2 },
  { type: "openai-responses-retained-compaction" },
  { type: "openai-responses-reasoning" },
  { type: "something-else" },
];

describe("session compaction replay checkpoint", () => {
  it("recognises exactly the checkpoints the provider transports recognise", () => {
    for (const replay of replays) {
      expect(isCompactionReplayCheckpoint(replay)).toBe(transportIsCheckpoint(replay));
    }
  });

  it("strips a message the same way the provider transports do", () => {
    for (const providerReplay of replays) {
      const message = {
        role: "assistant",
        content: [{ type: "text", text: "kept" }],
        ...(providerReplay === undefined ? {} : { providerReplay }),
      } as unknown as AssistantMessage;
      expect(stripCompactionReplayCheckpoint(message)).toEqual(transportStrip(message));
    }
  });
});
