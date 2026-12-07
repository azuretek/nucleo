import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isCompactionReplayCheckpoint as transportIsCheckpoint,
  stripCompactionReplayCheckpoint as transportStrip,
} from "@openclaw/ai/transports";
import {
  isCompactionReplayCheckpoint,
  stripCompactionReplayCheckpoint,
  type AssistantMessage,
} from "@openclaw/llm-core/types";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

// Every session transcript worker isolate loads these modules, so a provider transport import here
// puts the provider SDKs in each of them.
const sessionWorkerModules = [
  "src/config/sessions/session-accessor.sqlite-model-context.ts",
  "src/config/sessions/session-accessor.sqlite-parent-fork.ts",
  "packages/agent-core/src/harness/session/session.ts",
];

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

describe("session worker imports", () => {
  it("keeps the provider transports out of modules every session worker loads", () => {
    for (const file of sessionWorkerModules) {
      const source = fs.readFileSync(path.join(repoRoot, file), "utf8");
      expect(source, file).not.toContain('from "@openclaw/ai/transports"');
    }
  });

  it("recognises and strips exactly the checkpoints the provider transports do", () => {
    for (const providerReplay of replays) {
      expect(isCompactionReplayCheckpoint(providerReplay)).toBe(
        transportIsCheckpoint(providerReplay),
      );
      const message = {
        role: "assistant",
        content: [{ type: "text", text: "kept" }],
        ...(providerReplay === undefined ? {} : { providerReplay }),
      } as unknown as AssistantMessage;
      expect(stripCompactionReplayCheckpoint(message)).toEqual(transportStrip(message));
    }
  });
});
