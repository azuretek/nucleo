import assert from "node:assert/strict";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import {
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
} from "../config/sessions/session-accessor.js";
import type { CronEvent, CronJob } from "../cron/types.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  automationFailureConversationText,
  automationResultConversationText,
  automationRunConversationKey,
  createAutomationResultConversation,
  openAutomationFailureConversation,
} from "./automation-result-conversation.js";

const SECRET = "sk-ant-abcdefghijklmnopqrstuvwxyz";

function job(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "watcher",
    name: "hourly-watcher",
    description: "Hourly watcher",
    agentId: "main",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "cron", expr: "0 * * * *", tz: "America/Los_Angeles" },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Check the feed" },
    ownerProfileId: "profile-rosa",
    resultConversation: true,
    state: {},
    ...overrides,
  } as CronJob;
}

function failed(overrides: Partial<CronEvent> = {}): CronEvent {
  return {
    jobId: "watcher",
    action: "finished",
    status: "error",
    runId: "run-3",
    error: `the feed rejected key ${SECRET}`,
    summary: "Fetched the feed page.\n\nThe parser stopped at line 3.",
    ...overrides,
  };
}

async function messagesOf(sessionKey: string) {
  const entry = loadSessionEntryReadOnly({ agentId: "main", sessionKey });
  assert(entry);
  const events = await loadTranscriptEvents({
    agentId: "main",
    sessionKey,
    sessionId: entry.sessionId,
  });
  return {
    entry,
    messages: events.flatMap((event: unknown) =>
      isRecord(event) && event.type === "message" ? [event.message] : [],
    ),
  };
}

describe("a successful run's result conversation text", () => {
  it("masks secrets in the result of a job that opens each result as a conversation", () => {
    const text = automationResultConversationText(
      { action: "finished", status: "ok", summary: "deploy done token=" + SECRET },
      job(),
    );
    expect(text).toContain("deploy done");
    expect(text).not.toContain(SECRET);
  });
});

describe("a failed run's conversation text", () => {
  it("shows the status, the error and the summary, with secrets masked", () => {
    const text = automationFailureConversationText(failed());
    expect(text).toContain("**Status:** Error");
    expect(text).toContain("the feed rejected key");
    expect(text).not.toContain(SECRET);
    expect(text).toContain("The parser stopped at line 3.");
  });

  it("names a failed condition check as the run page does", () => {
    expect(automationFailureConversationText({ ...failed(), triggerFired: false })).toContain(
      "**Status:** Condition check failed",
    );
  });

  it("is absent for a run that did not fail", () => {
    expect(automationFailureConversationText(failed({ status: "ok" }))).toBeUndefined();
    expect(automationFailureConversationText(failed({ status: "skipped" }))).toBeUndefined();
  });
});

describe("a failed run's conversation", () => {
  it("is titled as a failure and seeded with what failed, once per run", async () => {
    await withOpenClawTestState({ label: "automation-failure-conversation" }, async () => {
      const open = () =>
        createAutomationResultConversation({
          cfg: {},
          job: job(),
          agentId: "main",
          runId: "run-3",
          text: automationFailureConversationText(failed()) ?? "",
          failed: true,
          nowMs: Date.UTC(2026, 11, 28, 17),
        });
      const sessionKey = await open();
      expect(sessionKey).toBe(automationRunConversationKey("main", "watcher", "run-3"));
      expect(await open()).toBe(sessionKey);
      const { entry, messages } = await messagesOf(sessionKey);
      expect(entry).toMatchObject({
        displayName: "Hourly watcher failed, Mon Dec 28",
        createdVia: "cron",
        createdActor: { type: "human", source: "profile", id: "profile-rosa" },
        automationResult: { jobId: "watcher", runId: "run-3", title: "Hourly watcher" },
      });
      expect(entry.modelOverride).toBeUndefined();
      expect(entry.providerOverride).toBeUndefined();
      expect(entry.visibility).toBeUndefined();
      expect(entry).not.toHaveProperty("toolsAllow");
      expect(messages).toHaveLength(1);
      expect((messages[0] as { content: unknown }).content).toEqual([
        { type: "text", text: expect.any(String) },
      ]);
      expect(messages[0]).toMatchObject({
        role: "assistant",
        model: "automation-result",
        openclawAutomation: { kind: "cron", jobId: "watcher", runId: "run-3" },
      });
      expect(JSON.stringify(messages[0])).not.toContain(SECRET);
    });
  });

  it("gives each run its own key, per agent", () => {
    const key = automationRunConversationKey("main", "watcher", "run-3");
    expect(key).toMatch(/^agent:main:dashboard:automation-result-[0-9a-f-]{36}$/u);
    expect(automationRunConversationKey("main", "watcher", "run-4")).not.toBe(key);
    expect(automationRunConversationKey("ops", "watcher", "run-3")).not.toBe(key);
  });
});

describe("opening a failed run's conversation", () => {
  function open(evt: CronEvent, cronJob: CronJob | undefined, notificationHeld: boolean) {
    const onSkip = vi.fn<(reason: string) => void>();
    const onError = vi.fn();
    const publish = vi.fn();
    openAutomationFailureConversation({
      evt,
      job: cronJob,
      cfg: {},
      resolveAgentId: () => "main",
      publish,
      onError,
      onSkip,
      notificationHeld,
    });
    return { onSkip, onError, publish };
  }

  it("opens one when the failure notification goes out", async () => {
    await withOpenClawTestState({ label: "automation-failure-conversation-open" }, async () => {
      const { publish, onSkip, onError } = open(failed(), job(), false);
      await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
      expect(onSkip).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      const conversation = publish.mock.calls[0]?.[0] as { sessionKey: string } | undefined;
      expect(conversation?.sessionKey).toBe(
        automationRunConversationKey("main", "watcher", "run-3"),
      );
      const { entry } = await messagesOf(conversation!.sessionKey);
      expect(entry.displayName).toMatch(/^Hourly watcher failed, /u);
    });
  });

  it("opens none, and says why, when the failure alert policy holds the run", () => {
    const { publish, onSkip } = open(failed(), job(), true);
    expect(onSkip).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/held/u));
    expect(publish).toHaveBeenCalledExactlyOnceWith();
  });

  it("stays quiet for an automation that did not opt in", () => {
    const { publish, onSkip } = open(failed(), job({ resultConversation: undefined }), false);
    expect(onSkip).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledExactlyOnceWith();
  });
});
