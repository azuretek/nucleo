import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const maintenanceState = vi.hoisted(() => ({
  archiveAutomationResultsAfterMs: (3 * 24 * 60 * 60 * 1000) as number | null,
}));

vi.mock("./store-maintenance-runtime.js", () => ({
  resolveMaintenanceConfig: () => ({
    mode: "enforce",
    pruneAfterMs: 30 * DAY_MS,
    archiveDashboardAfterMs: 7 * DAY_MS,
    archiveAutomationResultsAfterMs: maintenanceState.archiveAutomationResultsAfterMs,
    modelRunPruneAfterMs: DAY_MS,
    maxEntries: 500,
    preserveRecentMs: null,
    resetArchiveRetentionMs: null,
    maxDiskBytes: null,
    highWaterBytes: null,
  }),
}));

import { runSessionsCleanup } from "./cleanup-service.js";
import { loadSessionEntryReadOnly, replaceSessionEntrySync } from "./session-accessor.js";
import { resolveMaintenanceConfigFromInput } from "./store-maintenance.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const result = (id: string) => `agent:main:dashboard:automation-result-${id}`;

async function cleanUp(entries: Record<string, Record<string, number>>) {
  const storePath = path.join(
    tempDirs.make("openclaw-automation-result-archive-"),
    "agents",
    "main",
    "sessions",
    "sessions.json",
  );
  const now = Date.now();
  for (const [sessionKey, fields] of Object.entries(entries)) {
    replaceSessionEntrySync({ sessionKey, storePath }, {
      sessionId: `session-${sessionKey.split(":").at(-1)}`,
      ...Object.fromEntries(Object.entries(fields).map(([field, ago]) => [field, now - ago])),
    } as { sessionId: string; updatedAt: number });
  }
  await runSessionsCleanup({
    cfg: {},
    opts: { enforce: true },
    targets: [{ agentId: "main", storePath }],
  });
  return (sessionKey: string) => loadSessionEntryReadOnly({ sessionKey, storePath });
}

describe("automation result conversation archiving", () => {
  afterEach(() => {
    closeOpenClawAgentDatabasesForTest();
    maintenanceState.archiveAutomationResultsAfterMs = 3 * DAY_MS;
  });

  it("archives a result conversation idle past the cutoff and keeps the rest", async () => {
    const read = await cleanUp({
      [result("idle")]: { updatedAt: 4 * DAY_MS },
      [result("fresh")]: { updatedAt: 2 * DAY_MS },
      [result("replied")]: { updatedAt: 5 * DAY_MS, lastInteractionAt: DAY_MS },
      [result("pinned")]: { updatedAt: 10 * DAY_MS, pinnedAt: 9 * DAY_MS },
      "agent:main:dashboard:ordinary": { updatedAt: 4 * DAY_MS },
    });
    expect(read(result("idle"))).toMatchObject({
      archivedAt: expect.any(Number),
      archiveReason: "automation-result-idle",
    });
    for (const kept of [result("fresh"), result("replied"), result("pinned")]) {
      expect(read(kept)?.archivedAt).toBeUndefined();
    }
    expect(read("agent:main:dashboard:ordinary")?.archivedAt).toBeUndefined();
    expect(read(result("idle"))?.sessionId).toBe("session-automation-result-idle");
  });

  it("leaves result conversations to the dashboard rule when turned off", async () => {
    maintenanceState.archiveAutomationResultsAfterMs = null;
    const read = await cleanUp({
      [result("idle")]: { updatedAt: 4 * DAY_MS },
      [result("old")]: { updatedAt: 8 * DAY_MS },
    });
    expect(read(result("idle"))?.archivedAt).toBeUndefined();
    expect(read(result("old"))).toMatchObject({ archiveReason: "stale-dashboard" });
  });

  it("defaults to three days, accepts a duration, and turns off with false or 0", () => {
    expect(
      (
        [
          undefined,
          { archiveAutomationResultsAfter: "12h" },
          { archiveAutomationResultsAfter: false },
          { archiveAutomationResultsAfter: 0 },
        ] as const
      ).map((config) => resolveMaintenanceConfigFromInput(config).archiveAutomationResultsAfterMs),
    ).toEqual([3 * DAY_MS, 12 * 60 * 60 * 1000, null, null]);
  });
});
