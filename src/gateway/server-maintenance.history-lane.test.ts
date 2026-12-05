import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSessionHistoryReadLane } from "../config/sessions/session-history-read-lane.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { createGatewayMaintenanceStateForTest } from "./test-helpers.maintenance-state.js";

vi.mock("../media/store.js", async () => {
  const actual = await vi.importActual<typeof import("../media/store.js")>("../media/store.js");
  return {
    ...actual,
    cleanOldMedia: vi.fn(async () => {}),
    pruneOutboundMedia: vi.fn(async () => {}),
    prunePlaybackTranscodeCache: vi.fn(async () => {}),
  };
});

afterEach(() => {
  resetGatewayWorkAdmission();
  vi.useRealTimers();
});

describe("managed outgoing media cleanup", () => {
  it("reads session history on the maintenance worker, not the foreground one", async () => {
    vi.useFakeTimers();
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    const lanes: string[] = [];
    const timers = startGatewayMaintenanceTimers({
      ...createGatewayMaintenanceStateForTest(),
      logHealth: { info: vi.fn(), error: vi.fn() },
      runWorktreeGc: async () => undefined,
      runDeliveryQueueMediaGc: async () => undefined,
      runManagedOutgoingMediaGc: async () => {
        await Promise.resolve();
        lanes.push(resolveSessionHistoryReadLane());
        return { deletedRecordCount: 0, deletedFileCount: 0, retainedCount: 0 };
      },
    });
    try {
      timers.startMediaCleanup();
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => expect(lanes).toEqual(["maintenance"]));
      // Foreground reads elsewhere keep the foreground worker.
      expect(resolveSessionHistoryReadLane()).toBe("foreground");
    } finally {
      await timers.stopPeriodicTasks();
      await timers.skillUsageCleanup();
    }
  });
});
