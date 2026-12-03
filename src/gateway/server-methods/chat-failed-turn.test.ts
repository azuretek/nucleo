import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CustomMessageReport,
  TranscriptReport,
} from "../../config/sessions/session-accessor.sqlite-transcript-reports.kernel.js";

const transcript = vi.hoisted(() => ({
  latest: undefined as CustomMessageReport | undefined,
  assistantRuns: new Set<string>(),
  appended: [] as unknown[],
}));

vi.mock("../../config/sessions/session-accessor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/session-accessor.js")>()),
  // The real appender selects against the latest report and appends in one branch revision.
  appendSessionTranscriptReport: vi.fn(async (_scope: unknown, report: TranscriptReport) => {
    if (report.kind !== "custom") {
      throw new Error("unexpected report");
    }
    if (
      report.suppressWhenAssistantRun &&
      transcript.assistantRuns.has(report.suppressWhenAssistantRun)
    ) {
      return { ok: true, value: undefined };
    }
    const selected = report.selectReport(transcript.latest);
    if (selected) {
      transcript.latest = {
        customType: selected.customType,
        content: selected.content,
        details: selected.details,
      };
      transcript.appended.push(selected);
    }
    return { ok: true, value: undefined };
  }),
}));

vi.mock("../../config/sessions/session-accessor.pending-inputs.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../config/sessions/session-accessor.pending-inputs.js")
  >()),
  readSessionSubmittedInput: vi.fn(() => ({ role: "user", content: "Do it" })),
}));

vi.mock("../session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils.js")>()),
  loadSessionEntry: vi.fn(() => ({
    agentId: "main",
    storePath: "/tmp/agent.sqlite",
    entry: { sessionId: "session-1" },
    canonicalKey: "agent:main:main",
  })),
}));

const { handleChatFailedTurn } = await import("./chat-failed-turn.js");

async function resolve(action: "retry" | "cancel", runId = "run-1") {
  const respond = vi.fn();
  await handleChatFailedTurn({
    request: { sessionKey: "agent:main:main", runId, action },
    respond,
    context: { getRuntimeConfig: () => ({}) },
  });
  return respond.mock.calls[0] as [boolean, unknown, { message?: string } | undefined];
}

beforeEach(() => {
  transcript.latest = {
    customType: "run-failed-before-reply",
    content: "busy",
    details: { runId: "run-1", errorKind: "worker_busy", retryable: true },
  };
  transcript.assistantRuns.clear();
  transcript.appended = [];
});

describe("retry or cancel a turn that failed before the model ran", () => {
  it("answers every retry with the same key, so the turn can run only once", async () => {
    const first = await resolve("retry");
    const second = await resolve("retry");
    expect(first).toEqual([
      true,
      { status: "retry", idempotencyKey: "run-1:retry", message: "Do it" },
    ]);
    expect(second).toEqual(first);
    expect(transcript.appended).toHaveLength(1);
  });

  it("cancels once, and then refuses a retry", async () => {
    expect(await resolve("cancel")).toEqual([true, { status: "cancelled" }]);
    const retry = await resolve("retry");
    expect(retry[0]).toBe(false);
    expect(retry[2]?.message).toBe("This message was already cancelled.");
    expect(transcript.appended).toHaveLength(1);
  });

  it("refuses a turn that failed for another reason, or that has moved on", async () => {
    transcript.latest = {
      customType: "run-failed-before-reply",
      content: "x",
      details: { runId: "run-1" },
    };
    expect((await resolve("retry"))[0]).toBe(false);
    transcript.latest = {
      customType: "run-failed-before-reply",
      content: "x",
      details: { runId: "run-2", retryable: true },
    };
    expect((await resolve("retry"))[0]).toBe(false);
    expect(transcript.appended).toHaveLength(0);
  });

  it("never retries a run that produced an assistant reply", async () => {
    transcript.assistantRuns.add("run-1");
    const retry = await resolve("retry");
    expect(retry[0]).toBe(false);
    expect(transcript.appended).toHaveLength(0);
  });
});
