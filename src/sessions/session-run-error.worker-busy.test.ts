import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptReport } from "../config/sessions/session-accessor.sqlite-transcript-reports.types.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { resolveSessionRunError } from "./session-run-error-format.js";
import { WORKER_BUSY_SUMMARY } from "./session-run-error-presentation.js";
import { isWorkerBusyFailure, recordGatewaySessionRunFailure } from "./session-run-error.js";

const appended = vi.hoisted(() => [] as unknown[]);

// mock-isolation: Capture run-failure notices without opening a real session store.
vi.mock("../config/sessions/session-accessor.js", () => ({
  appendSessionTranscriptReport: vi.fn(async (_scope: unknown, report: TranscriptReport) => {
    if (report.kind === "custom") {
      appended.push(report.selectReport(undefined));
    }
    return { ok: true, value: undefined };
  }),
}));

const target = {
  agentId: "main",
  sessionKey: "agent:main:main",
  sessionId: "s",
  storePath: "/synthetic/sessions.json",
};

beforeEach(() => {
  appended.length = 0;
});

describe("a turn stopped by a busy Gateway", () => {
  it("is reported as busy and retryable, without the raw worker error", async () => {
    await recordGatewaySessionRunFailure({
      target,
      runId: "run-1",
      source: "chat.send",
      error:
        "WorkerTaskError: worker task did not start in time (pool=Session model context, queued 15003 ms, running 0 ms)",
    });
    expect(appended).toEqual([
      expect.objectContaining({
        customType: "run-failed-before-reply",
        content: WORKER_BUSY_SUMMARY,
        details: expect.objectContaining({
          runId: "run-1",
          errorKind: "worker_busy",
          retryable: true,
        }),
      }),
    ]);
    expect(resolveSessionRunError({ error: "worker task timed out (pool=x)" }, "failed")).toBe(
      WORKER_BUSY_SUMMARY,
    );
  });

  it("classifies the typed refusal, but not a worker task that ran and failed", () => {
    expect(isWorkerBusyFailure(new WorkerTaskError("queue full", "overloaded"))).toBe(true);
    expect(
      isWorkerBusyFailure(new Error("dispatch", { cause: new WorkerTaskError("t", "timeout") })),
    ).toBe(true);
    expect(isWorkerBusyFailure(new WorkerTaskError("boom", "failed"))).toBe(false);
    expect(isWorkerBusyFailure("provider rejected the request")).toBe(false);
  });

  it("keeps any other failure as it was, and not retryable", async () => {
    await recordGatewaySessionRunFailure({
      target,
      runId: "run-2",
      source: "chat.send",
      error: "provider rejected the request",
    });
    expect(appended).toEqual([
      expect.objectContaining({
        details: expect.not.objectContaining({ retryable: true }),
      }),
    ]);
    expect(appended[0]).not.toMatchObject({ content: WORKER_BUSY_SUMMARY });
  });
});
