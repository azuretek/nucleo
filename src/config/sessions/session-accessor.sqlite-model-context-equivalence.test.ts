import { expect, it, vi } from "vitest";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  replaceSessionEntry,
  replaceTranscriptEvents,
  waitForSessionTranscriptProjection,
} from "./session-accessor.js";

const projection = vi.hoisted(() => ({ disabled: false, used: 0 }));

vi.mock("./session-accessor.sqlite-model-context-indexed.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./session-accessor.sqlite-model-context-indexed.js")>();
  return {
    readIndexedModelContextNavigation: (
      ...args: Parameters<typeof actual.readIndexedModelContextNavigation>
    ) => {
      if (projection.disabled) {
        return undefined;
      }
      const entries = actual.readIndexedModelContextNavigation(...args);
      projection.used += entries ? 1 : 0;
      return entries;
    },
  };
});

const { readSessionTranscriptModelContext } =
  await import("./session-accessor.sqlite-model-context.js");

let clock = 0;
const at = () => new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString();
const user = (id: string, parentId: string | null, text: string) => ({
  type: "message",
  id,
  parentId,
  timestamp: at(),
  message: { role: "user", content: text, timestamp: clock },
});
const assistant = (id: string, parentId: string, text: string, model = "model-a") => ({
  type: "message",
  id,
  parentId,
  timestamp: at(),
  message: {
    role: "assistant",
    content: [{ type: "text", text }],
    provider: "provider-a",
    model,
    api: "openai-responses",
    stopReason: "stop",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
    timestamp: clock,
  },
});
const toolCall = (id: string, parentId: string, callId: string) => ({
  ...assistant(id, parentId, "calling"),
  message: {
    ...assistant(id, parentId, "calling").message,
    content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: "notes.txt" } }],
    stopReason: "toolUse",
  },
});
const toolResult = (id: string, parentId: string, callId: string) => ({
  type: "message",
  id,
  parentId,
  timestamp: at(),
  message: {
    role: "toolResult",
    toolCallId: callId,
    toolName: "read",
    content: [{ type: "text", text: "notes" }],
    isError: false,
    timestamp: clock,
  },
});

function history(prefix: string, count: number, parentId: string | null) {
  const rows = [];
  let parent = parentId;
  for (let index = 0; index < count; index++) {
    const id = prefix + index;
    rows.push(
      index % 2 ? assistant(id, parent!, "answer " + index) : user(id, parent, "ask " + index),
    );
    parent = id;
  }
  return rows;
}

const scenarios: Record<string, () => Record<string, unknown>[]> = {
  "compaction keeping a suffix, with older model and thinking markers": () => [
    user("u0", null, "start"),
    {
      type: "model_change",
      id: "m0",
      parentId: "u0",
      timestamp: at(),
      provider: "provider-a",
      modelId: "model-b",
    },
    {
      type: "thinking_level_change",
      id: "t0",
      parentId: "m0",
      timestamp: at(),
      thinkingLevel: "high",
    },
    ...history("h", 12, "t0"),
    {
      type: "compaction",
      id: "c0",
      parentId: "h11",
      timestamp: at(),
      firstKeptEntryId: "h8",
      summary: "Earlier work",
      tokensBefore: 9000,
    },
    user("u1", "c0", "next"),
    toolCall("a1", "u1", "call-1"),
    toolResult("r1", "a1", "call-1"),
    assistant("a2", "r1", "done"),
  ],
  "an assistant after the last model marker supersedes it": () => [
    user("u0", null, "start"),
    {
      type: "model_change",
      id: "m0",
      parentId: "u0",
      timestamp: at(),
      provider: "provider-a",
      modelId: "model-b",
    },
    ...history("h", 6, "m0"),
    assistant("late", "h5", "later model", "model-c"),
    {
      type: "compaction",
      id: "c0",
      parentId: "late",
      timestamp: at(),
      firstKeptEntryId: "late",
      summary: "Earlier",
      tokensBefore: 9000,
    },
    user("u1", "c0", "next"),
  ],
  "compaction without a kept suffix": () => [
    ...history("h", 8, null),
    {
      type: "compaction",
      id: "c0",
      parentId: "h7",
      timestamp: at(),
      summary: "All earlier work",
      tokensBefore: 9000,
    },
    user("u1", "c0", "next"),
    assistant("a1", "u1", "reply"),
  ],
  "two compactions use the latest": () => [
    ...history("h", 6, null),
    {
      type: "compaction",
      id: "c0",
      parentId: "h5",
      timestamp: at(),
      firstKeptEntryId: "h4",
      summary: "First",
      tokensBefore: 9000,
    },
    ...history("g", 6, "c0"),
    {
      type: "compaction",
      id: "c1",
      parentId: "g5",
      timestamp: at(),
      firstKeptEntryId: "g3",
      summary: "Second",
      tokensBefore: 9000,
    },
    user("u1", "c1", "next"),
  ],
  "a reset boundary": () => [
    ...history("h", 6, null),
    { type: "reset", id: "z0", parentId: "h5", timestamp: at(), reason: "new" },
    user("u1", "z0", "fresh start"),
    assistant("a1", "u1", "reply"),
  ],
};

it.each(Object.keys(scenarios))(
  "the projection-bounded read equals the full tree read: %s",
  async (name) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
      const scope = {
        agentId: "main",
        sessionId: "context-equivalence",
        sessionKey: "agent:main:context-equivalence",
        storePath: database.path,
      };
      await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
      await replaceTranscriptEvents(scope, [
        { type: "session", id: scope.sessionId, version: 3 },
        ...scenarios[name]!(),
      ]);
      await waitForSessionTranscriptProjection(scope);
      for (const limits of [
        { maxBytes: 1_000_000, maxEvents: 1000 },
        { maxBytes: 1_000_000, maxEvents: 3 },
      ]) {
        projection.disabled = true;
        const full = readSessionTranscriptModelContext(scope, undefined, limits);
        projection.disabled = false;
        projection.used = 0;
        const bounded = readSessionTranscriptModelContext(scope, undefined, limits);
        expect(bounded).toEqual(full);
        // The scenario must exercise the projection reader, not its fallback.
        expect(projection.used).toBe(1);
      }
    });
  },
);
