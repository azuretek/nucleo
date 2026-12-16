import { describe, expect, it } from "vitest";
import { WORKER_BUSY_SUMMARY } from "../sessions/session-run-error-presentation.js";
import { readFailedTurnResolution, readRunFailureNotice } from "../shared/run-failure-notice.js";
import { projectChatDisplayMessages } from "./chat-display-projection.js";

describe("a turn the Gateway was too busy to start, in chat history", () => {
  it("shows clients only that the failure is retryable, and which answer settled it", () => {
    const [failure, resolution] = projectChatDisplayMessages([
      {
        role: "custom",
        customType: "run-failed-before-reply",
        content: WORKER_BUSY_SUMMARY,
        details: {
          runId: "run-1",
          error: "PRIVATE_WORKER_DIAGNOSTIC",
          errorKind: "worker_busy",
          retryable: true,
        },
        __openclaw: { id: "failure", seq: 2, runId: "run-1" },
      },
      {
        role: "custom",
        customType: "run-failed-resolution",
        content: "This message was cancelled and will not run.",
        display: true,
        details: { runId: "run-1", action: "cancel" },
        __openclaw: { id: "resolution", seq: 3 },
      },
    ]);
    expect(readRunFailureNotice(failure)).toMatchObject({ runId: "run-1", retryable: true });
    expect(JSON.stringify(failure)).not.toContain("PRIVATE_WORKER_DIAGNOSTIC");
    expect(readFailedTurnResolution(resolution)).toEqual({ runId: "run-1", action: "cancel" });
  });
});
