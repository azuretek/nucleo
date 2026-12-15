import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptReport } from "../config/sessions/session-accessor.sqlite-transcript-reports.kernel.js";

const appended = vi.hoisted(() => [] as unknown[]);

vi.mock("../config/sessions/session-accessor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/session-accessor.js")>()),
  appendSessionTranscriptReport: vi.fn(async (_scope: unknown, report: TranscriptReport) => {
    if (report.kind === "custom") {
      appended.push(report.selectReport(undefined));
    }
    return { ok: true, value: undefined };
  }),
}));

const { recordGatewaySessionRunFailure, resolveSessionRunError } =
  await import("./session-run-error.js");
const { WORKER_BUSY_SUMMARY } = await import("./session-run-error-presentation.js");

beforeEach(() => {
  appended.length = 0;
});

describe("a turn stopped by a busy server", () => {
  it("is reported as busy and retryable, without the raw worker error", async () => {
    await recordGatewaySessionRunFailure({
      target: {
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionId: "s",
        storePath: "/tmp/x",
      },
      runId: "run-1",
      source: "session-lifecycle",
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

  it("keeps any other failure as it was, and not retryable", async () => {
    await recordGatewaySessionRunFailure({
      target: {
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionId: "s",
        storePath: "/tmp/x",
      },
      runId: "run-2",
      source: "session-lifecycle",
      error: "provider rejected the request",
    });
    expect(appended).toEqual([
      expect.objectContaining({
        content: "This turn ended before a reply: provider rejected the request",
        details: { runId: "run-2", error: "provider rejected the request" },
      }),
    ]);
  });
});

describe("a busy worker failure inside a wrapper", () => {
  it("is still reported as busy and retryable", async () => {
    const { WorkerTaskError } = await import("../infra/worker-task-error.js");
    const busy = new WorkerTaskError("worker task did not start in time", "timeout", {
      pool: "Session history",
      queuedMs: 5000,
      runMs: 0,
    });
    await recordGatewaySessionRunFailure({
      target: {
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionId: "s",
        storePath: "/tmp/x",
      },
      runId: "run-nested",
      source: "session-lifecycle",
      error: new AggregateError(
        [new Error("cleanup failed"), new Error("turn stopped", { cause: busy })],
        "turn failed",
      ),
    });
    expect(appended).toEqual([
      expect.objectContaining({
        content: WORKER_BUSY_SUMMARY,
        details: expect.objectContaining({
          runId: "run-nested",
          errorKind: "worker_busy",
          retryable: true,
          worker: { pool: "Session history", queuedMs: 5000, runMs: 0 },
        }),
      }),
    ]);
  });

  it("does not call an ordinary failure busy because it wraps one", async () => {
    const { isWorkerBusyFailure } = await import("./session-run-error-presentation.js");
    const { WorkerTaskError } = await import("../infra/worker-task-error.js");
    expect(isWorkerBusyFailure(new Error("provider failed", { cause: new Error("socket") }))).toBe(
      false,
    );
    expect(
      isWorkerBusyFailure(new Error("x", { cause: new WorkerTaskError("crashed", "failed") })),
    ).toBe(false);
  });
});
