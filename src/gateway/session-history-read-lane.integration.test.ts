import { channel } from "node:diagnostics_channel";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { waitForSessionTranscriptProjection } from "../config/sessions/session-accessor.js";
import {
  createSessionColdStorageFixture,
  currentId,
} from "../config/sessions/session-cold-storage.test-support.js";
import { runOnSessionHistoryMaintenanceLane } from "../config/sessions/session-history-read-lane.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { readSessionMessagesWithSourceAsync } from "./session-transcript-readers.js";

it("runs a maintenance task's history read on the maintenance worker", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const fixture = await createSessionColdStorageFixture(state.statePath("history-lane.sqlite"));
    const target = { ...fixture.scope, sessionId: currentId };
    await waitForSessionTranscriptProjection(target);
    const pools: string[] = [];
    const record = (message: unknown) => {
      if (
        isRecord(message) &&
        typeof message.pool === "string" &&
        typeof message.worker === "string" &&
        message.worker.startsWith("session-transcript.worker")
      ) {
        pools.push(message.pool);
      }
    };
    const tasks = channel("openclaw.worker.task");
    tasks.subscribe(record);
    const options = {
      mode: "full" as const,
      reason: "managed outgoing attachment index",
      allowResetArchiveFallback: true,
    };
    try {
      await runOnSessionHistoryMaintenanceLane(() =>
        readSessionMessagesWithSourceAsync(target, options),
      );
      expect(pools).toContain("Session maintenance");
      expect(pools).not.toContain("Session history");
      pools.length = 0;
      await readSessionMessagesWithSourceAsync(target, options);
      expect(pools).toContain("Session history");
      expect(pools).not.toContain("Session maintenance");
    } finally {
      tasks.unsubscribe(record);
    }
  });
});
