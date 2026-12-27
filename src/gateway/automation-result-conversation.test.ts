import assert from "node:assert/strict";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import {
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
} from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CronEvent, CronJob } from "../cron/types.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  automationResultConversationText,
  createAutomationResultConversation,
  openAutomationResultConversation,
  resolveAutomationResultConversationActor,
} from "./automation-result-conversation.js";

function job(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "brief",
    name: "morning-brief",
    description: "Morning brief",
    agentId: "main",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "cron", expr: "0 7 * * *", tz: "America/Los_Angeles" },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "command", argv: ["brief"] },
    ownerProfileId: "profile-rosa",
    resultConversation: true,
    state: {},
    ...overrides,
  } as CronJob;
}

function finished(overrides: Partial<CronEvent> = {}): CronEvent {
  return {
    jobId: "brief",
    action: "finished",
    status: "ok",
    runId: "run-9",
    summary: "stdout:\nThree meetings today.\nLunch with Pat at noon.\n",
    ...overrides,
  };
}

describe("automation result conversation text", () => {
  it("keeps a command's whole output without its stream heading", () => {
    expect(automationResultConversationText(finished(), job())).toBe(
      "Three meetings today.\nLunch with Pat at noon.",
    );
  });

  it("keeps an agent turn's final reply", () => {
    expect(
      automationResultConversationText(
        finished({ summary: "Here is your brief.\n\nNothing urgent." }),
        job({ payload: { kind: "agentTurn", message: "Brief me" } }),
      ),
    ).toBe("Here is your brief.\n\nNothing urgent.");
  });

  it.each([
    ["empty output", finished({ summary: undefined }), job()],
    ["blank output", finished({ summary: " \n\t\n" }), job()],
    ["only the stream heading", finished({ summary: "stdout:\n" }), job()],
    ["a silent reply", finished({ deliverySuppressionReason: "silent" }), job()],
    ["a heartbeat reply", finished({ deliverySuppressionReason: "heartbeat" }), job()],
    ["a no-change result", finished({ result: { outcome: "no_change" } }), job()],
    ["a failed run", finished({ status: "error", error: "boom" }), job()],
    ["a skipped run", finished({ status: "skipped" }), job()],
    ["an automation that is not opted in", finished(), job({ resultConversation: undefined })],
    ["no job snapshot", finished(), undefined],
  ])("is absent for %s", (_case, evt, cronJob) => {
    expect(automationResultConversationText(evt, cronJob)).toBeUndefined();
  });
});

describe("automation result conversations", () => {
  it("opens a new conversation for the job's agent and owner with the result as its first reply", async () => {
    await withOpenClawTestState({ label: "automation-result-conversation" }, async () => {
      const sessionKey = await createAutomationResultConversation({
        cfg: {},
        job: job(),
        agentId: "main",
        runId: "run-9",
        text: "Three meetings today.",
        nowMs: Date.UTC(2026, 11, 27, 15),
      });
      expect(sessionKey).toMatch(/^agent:main:dashboard:automation-result-[0-9a-f-]{36}$/u);
      const entry = loadSessionEntryReadOnly({ agentId: "main", sessionKey });
      assert(entry);
      expect(entry).toMatchObject({
        displayName: "Morning brief, Sun Dec 27",
        createdVia: "cron",
        createdActor: { type: "human", source: "profile", id: "profile-rosa" },
        automationResult: { jobId: "brief", runId: "run-9", title: "Morning brief" },
      });
      expect(entry.visibility).toBeUndefined();
      expect(entry.modelOverride).toBeUndefined();
      expect(entry.providerOverride).toBeUndefined();
      const events = await loadTranscriptEvents({
        agentId: "main",
        sessionKey,
        sessionId: entry.sessionId,
      });
      const messages = events.flatMap((event: unknown) =>
        isRecord(event) && event.type === "message" ? [event.message] : [],
      );
      expect(messages).toEqual([
        expect.objectContaining({
          role: "assistant",
          content: [{ type: "text", text: "Three meetings today." }],
          model: "automation-result",
          openclawAutomation: {
            kind: "cron",
            jobId: "brief",
            runId: "run-9",
            title: "Morning brief",
          },
        }),
      ]);
    });
  });

  it("opens a separate conversation for each run", async () => {
    await withOpenClawTestState({ label: "automation-result-conversation-runs" }, async () => {
      const open = (runId: string) =>
        createAutomationResultConversation({
          cfg: {},
          job: job(),
          agentId: "main",
          runId,
          text: "A result.",
        });
      const first = await open("run-1");
      const second = await open("run-2");
      expect(first).not.toBe(second);
      expect(
        loadSessionEntryReadOnly({ agentId: "main", sessionKey: second })?.automationResult,
      ).toMatchObject({ runId: "run-2" });
    });
  });
});

describe("opening an automation result conversation", () => {
  const multiUser = { gateway: { roles: { default: "viewer" } } } as OpenClawConfig;

  function open(evt: CronEvent, cronJob: CronJob | undefined, cfg: OpenClawConfig = {}) {
    const onSkip = vi.fn<(reason: string) => void>();
    const onError = vi.fn();
    const publish = vi.fn();
    openAutomationResultConversation({
      evt,
      job: cronJob,
      cfg,
      resolveAgentId: () => "main",
      publish,
      onError,
      onSkip,
    });
    return { onSkip, onError, publish };
  }

  it("opens none for an ownerless job on a multi-user Gateway, and says why", () => {
    const { onSkip, onError, publish } = open(
      finished(),
      job({ ownerProfileId: undefined }),
      multiUser,
    );
    expect(onSkip).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/owner/u));
    expect(onError).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledExactlyOnceWith();
  });

  it.each([
    ["a failed run", finished({ status: "error", error: "boom" }), /status error/u],
    ["a silent reply", finished({ deliverySuppressionReason: "silent" }), /silent/u],
    ["a no-change result", finished({ result: { outcome: "no_change" } }), /no change/u],
    ["empty output", finished({ summary: undefined }), /no result/u],
    ["a run with no id", finished({ runId: undefined, runAtMs: undefined }), /no id/u],
  ])("says why it opens none for %s", (_case, evt, reason) => {
    const { onSkip, publish } = open(evt, job());
    expect(onSkip).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(reason));
    expect(publish).toHaveBeenCalledExactlyOnceWith();
  });

  it("stays quiet for an automation that did not opt in", () => {
    const { onSkip, publish } = open(finished(), job({ resultConversation: undefined }));
    expect(onSkip).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledExactlyOnceWith();
  });
});

describe("automation result conversation owner", () => {
  it("keeps the job's own owner", () => {
    expect(resolveAutomationResultConversationActor(job(), {})).toEqual({
      type: "human",
      source: "profile",
      id: "profile-rosa",
    });
  });

  it("gives an ownerless job the durable owner profile on a single-user Gateway", () => {
    expect(
      resolveAutomationResultConversationActor(job({ ownerProfileId: undefined }), {}),
    ).toEqual({ type: "human", source: "profile", id: "gateway-owner" });
  });

  it("gives an ownerless job no owner on a multi-user Gateway", () => {
    expect(
      resolveAutomationResultConversationActor(job({ ownerProfileId: undefined }), {
        gateway: { roles: { default: "viewer" } },
      } as OpenClawConfig),
    ).toBeUndefined();
  });
});
