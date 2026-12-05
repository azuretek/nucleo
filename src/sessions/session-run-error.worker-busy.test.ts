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
