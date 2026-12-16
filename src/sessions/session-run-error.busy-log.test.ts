import { beforeEach, describe, expect, it, vi } from "vitest";

const appended = vi.hoisted(() => [] as unknown[]);
const latestReport = vi.hoisted(() => ({ current: undefined as unknown }));
const busyLog = vi.hoisted(() => ({ warn: vi.fn() }));

// mock-isolation: Capture run-failure notices without opening a real session store.
vi.mock("../config/sessions/session-accessor.js", () => ({
  appendSessionTranscriptReport: vi.fn(
    async (
      _scope: unknown,
      report: { kind: string; selectReport?: (latest: never) => unknown },
    ) => {
      if (report.kind === "custom") {
        const selected = report.selectReport?.(latestReport.current as never);
        if (selected) {
          appended.push(selected);
        }
      }
      return { ok: true, value: undefined };
    },
  ),
}));

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...original,
    createSubsystemLogger: (name: string) =>
      name === "sessions/run-failure" ? busyLog : original.createSubsystemLogger(name),
  };
});

const { recordGatewaySessionRunFailure } = await import("./session-run-error.js");
const { WorkerTaskError } = await import("../infra/worker-task-pool.js");

const target = {
  agentId: "main",
  sessionKey: "agent:main:main",
  sessionId: "s",
  storePath: "/tmp/x",
};

beforeEach(() => {
  appended.length = 0;
  latestReport.current = undefined;
  busyLog.warn.mockClear();
});

describe("the busy refusal log line", () => {
  it("names the recording path, the pool and its timing for a typed failure", async () => {
    await recordGatewaySessionRunFailure({
      target,
      runId: "run-typed",
      source: "chat.send",
      error: new WorkerTaskError("worker task did not start in time", "timeout", {
        timing: { pool: "Session model context", queuedMs: 15_003, runMs: 0 },
      }),
    });
    expect(busyLog.warn).toHaveBeenCalledOnce();
    const line = busyLog.warn.mock.calls[0]?.[0] as string;
    expect(line).toContain("session run busy source=chat.send pool=Session model context");
    expect(line).toContain("queuedMs=15003 runMs=0");
    expect(line).toContain("session=agent:main:main runId=run-typed");
    expect(line).toContain("did not start in time");
  });

  it("reads the pool from a failure that arrived as text", async () => {
    await recordGatewaySessionRunFailure({
      target,
      runId: "run-text",
      source: "session-lifecycle",
      error:
        "WorkerTaskError: worker task capacity reached [readers 128/128] (pool=Session history admission, queued 0 ms, running 0 ms)",
    });
    expect(appended).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({
          worker: { pool: "Session history admission", queuedMs: 0, runMs: 0 },
        }),
      }),
    ]);
    const line = busyLog.warn.mock.calls[0]?.[0] as string;
    expect(line).toContain("source=session-lifecycle pool=Session history admission");
    expect(line).toContain("[readers 128/128]");
  });

  it("names the pool that refused at its own admission", async () => {
    await recordGatewaySessionRunFailure({
      target,
      runId: "run-capacity",
      source: "subagent-registry",
      error: new Error("turn stopped", {
        cause: new WorkerTaskError(
          "worker task capacity reached [pool pending tasks: pendingTasks=1 maxPendingTasks=1 inputBytes=8]",
          "overloaded",
          { timing: { pool: "Session model context", queuedMs: 0, runMs: 0 } },
        ),
      }),
    });
    const line = busyLog.warn.mock.calls[0]?.[0] as string;
    expect(line).toContain("source=subagent-registry pool=Session model context queuedMs=0");
    expect(line).toContain("pendingTasks=1 maxPendingTasks=1");
  });

  it("still logs a busy refusal whose pool is unknown", async () => {
    await recordGatewaySessionRunFailure({
      target,
      runId: "run-gateway",
      source: "restart-resume",
      error: "The server is busy. Please try again in a moment.",
    });
    const line = busyLog.warn.mock.calls[0]?.[0] as string;
    expect(line).toContain("source=restart-resume pool=unknown queuedMs=unknown runMs=unknown");
    expect(line).toContain("The server is busy");
  });

  it("logs nothing when the run already has its notice", async () => {
    latestReport.current = { details: { runId: "run-again" } };
    await recordGatewaySessionRunFailure({
      target,
      runId: "run-again",
      source: "session-lifecycle",
      error: "worker task timed out (pool=x, queued 1 ms, running 2 ms)",
    });
    expect(appended).toEqual([]);
    expect(busyLog.warn).not.toHaveBeenCalled();
  });

  it("logs nothing for a failure that was not a busy refusal", async () => {
    await recordGatewaySessionRunFailure({
      target,
      runId: "run-other",
      source: "followup-runner",
      error: "provider rejected the request",
    });
    await recordGatewaySessionRunFailure({
      target,
      runId: "run-worker-failed",
      source: "followup-runner",
      error: new WorkerTaskError("handler failure", "failed"),
    });
    expect(appended).toHaveLength(2);
    expect(busyLog.warn).not.toHaveBeenCalled();
  });
});
