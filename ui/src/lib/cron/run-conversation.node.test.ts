// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { CronRunLogEntry } from "../../api/types.ts";
import { cronRunConversationRunId, cronRunOpensConversation } from "./run-conversation.ts";

function run(overrides: Partial<CronRunLogEntry> = {}): CronRunLogEntry {
  return {
    ts: 2,
    jobId: "brief",
    action: "finished",
    status: "ok",
    runId: "run-9",
    summary: "Three meetings today.",
    ...overrides,
  };
}

describe("which runs open in a conversation", () => {
  it.each([
    ["a run with a result", run()],
    ["a failed run", run({ status: "error", summary: undefined, error: "boom" })],
    ["a run known only by its start", run({ runId: undefined, runAtMs: 1_000 })],
  ])("offers %s", (_case, entry) => {
    expect(cronRunOpensConversation(entry)).toBe(true);
  });

  it.each([
    ["a run with no output", run({ summary: undefined })],
    ["a silent reply", run({ deliverySuppressionReason: "silent" })],
    ["a heartbeat reply", run({ deliverySuppressionReason: "heartbeat" })],
    ["a no-change result", run({ result: { outcome: "no_change" } })],
    ["a skipped run", run({ status: "skipped" })],
    ["a run with no id", run({ runId: undefined, runAtMs: undefined })],
  ])("does not offer %s", (_case, entry) => {
    expect(cronRunOpensConversation(entry)).toBe(false);
  });

  it("names a run by its public id, or by its job and start", () => {
    expect(cronRunConversationRunId(run())).toBe("run-9");
    expect(cronRunConversationRunId(run({ runId: undefined, runAtMs: 1_000 }))).toMatch(/brief/u);
  });
});
