import { describe, expect, it, vi } from "vitest";
import { createInterruptedRecoveryCoordinator } from "./subagent-registry-restart-recovery-coordinator.js";
import type { RestartRecoveryResult } from "./subagent-registry-restart-recovery.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

function savedResult(runId: string): SubagentRunRecord {
  // SAFETY: The coordinator reads only identity and execution facts from the row.
  return {
    runId,
    childSessionKey: `agent:main:subagent:${runId}`,
    requesterSessionKey: "agent:main:main",
    createdAt: 1,
    execution: { status: "interrupted", startedAt: 1, endedAt: 2 },
  } as unknown as SubagentRunRecord;
}

function setup(result: RestartRecoveryResult) {
  const entry = savedResult("run-1");
  const runs = new Map([[entry.runId, entry]]);
  const recoverRow = vi.fn(async () => result);
  const finalizeRun = vi.fn(async () => false);
  const warn = vi.fn();
  const runtime = {};
  const coordinator = createInterruptedRecoveryCoordinator({
    runs,
    getRunsForChildSession: () => runs.values(),
    // SAFETY: The coordinator compares the runtime by identity only.
    getGatewayRuntime: () => runtime as never,
    finalizeRun,
    recoverRow,
    schedule: vi.fn(),
    warn,
  });
  return { coordinator, entry, recoverRow, warn };
}

describe("saved subagent result verification", () => {
  it("stops reading a child session that failed verification too often", async () => {
    const { coordinator, entry, recoverRow, warn } = setup({
      status: "terminal",
      error: "saved failure",
      verificationFailed: true,
    });
    for (let sweep = 0; sweep < 6; sweep++) {
      await expect(coordinator.recover(entry.runId, entry)).resolves.toBe(true);
    }
    // Three failed verification reads, then no more reads for this result.
    expect(recoverRow).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "stopped verifying a saved subagent result after repeated failures",
      { runId: "run-1", childSessionKey: "agent:main:subagent:run-1", attempts: 3 },
    );
  });

  it("keeps retrying a result whose verification read succeeds", async () => {
    const { coordinator, entry, recoverRow } = setup({ status: "terminal", error: "saved" });
    for (let sweep = 0; sweep < 6; sweep++) {
      await coordinator.recover(entry.runId, entry);
    }
    expect(recoverRow).toHaveBeenCalledTimes(6);
  });
});
