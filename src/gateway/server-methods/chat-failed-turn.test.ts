import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CustomMessageReport,
  TranscriptReport,
} from "../../config/sessions/session-accessor.sqlite-transcript-reports.types.js";
import { selectTranscriptReport } from "../../config/sessions/session-transcript-report-policy.js";

const transcript = vi.hoisted(() => ({
  latest: undefined as CustomMessageReport | undefined,
  assistantRuns: new Set<string>(),
  appended: [] as unknown[],
}));

// mock-isolation: The real appender selects against the latest report in one branch revision.
vi.mock("../../config/sessions/session-accessor.js", () => ({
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

// mock-isolation: The saved user turn is read from pending input or transcript storage.
vi.mock("../../config/sessions/session-accessor.pending-inputs.js", () => ({
  readSessionSubmittedInput: vi.fn(async () => ({ role: "user", content: "Do it" })),
}));

const { resolveFailedChatTurn } = await import("./chat-failed-turn.js");

const scope = {
  agentId: "main",
  sessionKey: "agent:main:main",
  sessionId: "session-1",
  storePath: "/synthetic/agent.sqlite",
};

async function resolve(action: "retry" | "cancel", runId = "run-1") {
  return resolveFailedChatTurn(scope, runId, action);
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

describe("retry or cancel a turn the Gateway was too busy to start", () => {
  it("answers every retry with the same key, so the turn can run only once", async () => {
    const first = await resolve("retry");
    const second = await resolve("retry");
    expect(first).toEqual({
      ok: true,
      result: { status: "retry", idempotencyKey: "run-1:retry", message: "Do it" },
    });
    expect(second).toEqual(first);
    expect(transcript.appended).toEqual([
      expect.objectContaining({
        customType: "run-failed-resolution",
        display: true,
        excludeFromContext: true,
        details: { runId: "run-1", action: "retry", retryIdempotencyKey: "run-1:retry" },
      }),
    ]);
  });

  it("cancels once, and then refuses a retry", async () => {
    expect(await resolve("cancel")).toEqual({ ok: true, result: { status: "cancelled" } });
    const retry = await resolve("retry");
    expect(retry.ok).toBe(false);
    expect(retry.ok ? undefined : retry.error.message).toBe("This message was already cancelled.");
    expect(transcript.appended).toHaveLength(1);
  });

  it("refuses a turn that failed for another reason, or that has moved on", async () => {
    transcript.latest = {
      customType: "run-failed-before-reply",
      content: "x",
      details: { runId: "run-1" },
    };
    expect((await resolve("retry")).ok).toBe(false);
    transcript.latest = {
      customType: "run-failed-before-reply",
      content: "x",
      details: { runId: "run-2", retryable: true },
    };
    expect((await resolve("retry")).ok).toBe(false);
    expect(transcript.appended).toHaveLength(0);
  });

  it("never retries a run that produced an assistant reply", async () => {
    transcript.assistantRuns.add("run-1");
    expect((await resolve("retry")).ok).toBe(false);
    expect(transcript.appended).toHaveLength(0);
  });
});

describe("the transcript report selection", () => {
  const branch = (assistantRunId?: string) => ({
    appendParentId: "leaf",
    path: [
      { id: "user", parentId: null, type: "message", seq: 1 },
      ...(assistantRunId
        ? [{ id: "reply", parentId: "user", type: "message", seq: 2, assistantRunId }]
        : []),
    ],
  });
  const selection = {
    kind: "custom",
    customTypes: ["run-failed-before-reply"],
    suppressWhenAssistantRun: "run-1",
  } as const;

  it("suppresses an answer once the run has an assistant row on the branch", () => {
    // SAFETY: Selection reads only each path entry's run identity and the append parent.
    const facts = (runId?: string) =>
      branch(runId) as unknown as Parameters<typeof selectTranscriptReport>[0];
    expect(selectTranscriptReport(facts("run-1"), () => undefined, selection).suppressed).toBe(
      true,
    );
    expect(selectTranscriptReport(facts("run-2"), () => undefined, selection).suppressed).toBe(
      false,
    );
    expect(
      selectTranscriptReport(facts("run-1"), () => undefined, {
        kind: "custom",
        customTypes: ["run-failed-before-reply"],
      }).suppressed,
    ).toBe(false);
  });
});
