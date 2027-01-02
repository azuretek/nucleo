import { afterEach, describe, expect, it, vi } from "vitest";
import {
  emitTrustedModelUsageDiagnosticEvent,
  onTrustedInternalDiagnosticEvent,
  registerAccountUsageSink,
  resetDiagnosticEventsForTest,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { readAccountUsage, registerAccountUsageTracking } from "./account-usage.js";

const everything = { startMs: 0, endMs: Number.MAX_SAFE_INTEGER };

function settle(usageKey: string, profileId?: string) {
  emitTrustedModelUsageDiagnosticEvent(
    {
      type: "model.usage",
      agentId: "main",
      provider: "anthropic",
      model: "claude",
      usage: { input: 30, output: 4 },
      costUsd: 0.001,
    },
    { usageKey, ...(profileId ? { profileId } : {}) },
  );
}

async function ledgerAfter(diagnosticsEnabled: boolean, emit: () => void) {
  const state = await createOpenClawTestState({ layout: "state-only" });
  try {
    setDiagnosticsEnabledForProcess(diagnosticsEnabled);
    const stop = registerAccountUsageTracking();
    emit();
    await waitForDiagnosticEventsDrained();
    await stop();
    return await readAccountUsage(everything);
  } finally {
    await state.cleanup();
  }
}

afterEach(() => {
  resetDiagnosticEventsForTest();
});

describe("account usage tracking", () => {
  it.each([
    ["disabled", false],
    ["enabled", true],
  ])("counts each run once with diagnostics %s", async (_label, diagnosticsEnabled) => {
    const totals = await ledgerAfter(diagnosticsEnabled, () => {
      settle("run-1", "alice");
      settle("run-2", "alice");
      settle("run-2", "alice");
      settle("run-3");
    });
    expect(totals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          profileId: "alice",
          runs: 2,
          inputTokens: 60,
          outputTokens: 8,
          costMicros: 2_000,
        }),
        expect.objectContaining({ profileId: null, runs: 1, inputTokens: 30 }),
      ]),
    );
    expect(totals).toHaveLength(2);
  });

  it("keeps diagnostic listeners off while diagnostics are disabled", async () => {
    setDiagnosticsEnabledForProcess(false);
    const seen: string[] = [];
    const stop = onTrustedInternalDiagnosticEvent((event) => seen.push(event.type), {
      include: ["model.usage"],
    });
    const counted: string[] = [];
    const stopSink = registerAccountUsageSink((_event, attribution) =>
      counted.push(attribution.usageKey),
    );
    try {
      settle("run-1", "alice");
      await waitForDiagnosticEventsDrained();
    } finally {
      stop();
      stopSink();
    }
    expect(seen).toEqual([]);
    expect(counted).toEqual(["run-1"]);
  });

  it("never lets a failing sink reach the run or the other sinks", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const counted: string[] = [];
    const stopFailing = registerAccountUsageSink(() => {
      throw new Error("ledger unavailable");
    });
    const stopCounting = registerAccountUsageSink((event, attribution) =>
      counted.push(`${attribution.profileId}:${event.usage.input}:${typeof event.ts}`),
    );
    try {
      expect(() => settle("run-1", "alice")).not.toThrow();
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("account usage sink error"));
    } finally {
      stopFailing();
      stopCounting();
      logged.mockRestore();
    }
    expect(counted).toEqual(["alice:30:number"]);
  });
});
