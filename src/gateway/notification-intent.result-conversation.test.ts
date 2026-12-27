import { describe, expect, it } from "vitest";
import { buildControlUiSessionPath } from "../../packages/session-url-contract/src/index.js";
import type { CronEvent, CronJob } from "../cron/types.js";
import { attentionThread } from "../shared/attention-rules.js";
import { resolveNotificationPath } from "./notification-authority.js";
import {
  automationResultNotificationFacts,
  resolveEventNotificationIntent,
} from "./notification-intent.js";

const conversationKey =
  "agent:ops:dashboard:automation-result-7d8f0c1e-4b2a-4c55-9d1e-2f3a4b5c6d7e";

function job(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "brief",
    name: "morning-brief",
    description: "Morning brief",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "next-heartbeat",
    payload: { kind: "command", argv: ["brief"] },
    notifyOnResult: true,
    resultConversation: true,
    state: {},
    ...overrides,
  } as CronJob;
}

const finished: CronEvent = {
  jobId: "brief",
  action: "finished",
  status: "ok",
  runId: "run-9",
  summary: "stdout:\nThree meetings today.",
};

function intentFor(conversation?: { agentId: string; sessionKey: string }) {
  const facts = automationResultNotificationFacts(finished, job(), conversation);
  return resolveEventNotificationIntent(
    "cron",
    { action: "finished", status: "ok", jobId: "brief", runId: "run-9" },
    {
      agentId: "ops",
      sessionKeys: ["agent:ops:cron:brief"],
      ...(facts ? { notificationAutomationResult: facts } : {}),
    },
  );
}

describe("automation result notification target", () => {
  it("opens the run's new conversation, which is also the thread viewing it clears", () => {
    const intent = intentFor({ agentId: "ops", sessionKey: conversationKey });
    expect(intent).toMatchObject({
      category: "automation-result",
      identifiedTitle: "Morning brief",
      tag: "openclaw-automation-result-brief",
      agentId: "ops",
      sessionKeys: [conversationKey],
    });
    expect(intent).not.toHaveProperty("path");
    expect(intent).not.toHaveProperty("runAnchor");
    expect(attentionThread(intent!)).toBe(conversationKey);
    expect(resolveNotificationPath(intent!, {})).toBe(
      buildControlUiSessionPath({
        namespace: "chat",
        sessionKey: conversationKey,
        exactKey: true,
      })?.slice(1),
    );
  });

  it("keeps the run page when no conversation was opened", () => {
    expect(intentFor()).toMatchObject({
      sessionKeys: ["agent:ops:cron:brief"],
      path: "automations?job=brief&run=run-9",
    });
  });
});
