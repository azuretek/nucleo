import { describe, expect, it } from "vitest";
import type { CronEvent, CronJob } from "../cron/types.js";
import {
  automationResultNotificationFacts,
  renderNotificationCopy,
  resolveEventNotificationIntent,
} from "./notification-intent.js";

function job(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "brief",
    name: "morning-brief",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "next-heartbeat",
    payload: { kind: "agentTurn", message: "Brief me" },
    notifyOnResult: true,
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
    summary: "\n\n**Three meetings today**, first at 9.\nSecond line.",
    ...overrides,
  };
}

/** The broadcast a finished run publishes, with the facts the cron producer captured. */
function intentFor(evt: CronEvent, cronJob: CronJob | undefined, sessionKeys: string[] = []) {
  const facts = automationResultNotificationFacts(evt, cronJob);
  return resolveEventNotificationIntent(
    "cron",
    { action: evt.action, status: evt.status, jobId: evt.jobId, runId: evt.runId },
    {
      agentId: "ops",
      sessionKeys,
      ...(facts ? { notificationAutomationResult: facts } : {}),
    },
  );
}

describe("automation result notifications", () => {
  it("raises one intent for an opted-in run that finished with text", () => {
    const intent = intentFor(finished(), job({ description: "Morning brief" }));
    expect(intent).toMatchObject({
      category: "automation-result",
      identifiedTitle: "Morning brief",
      tag: "openclaw-automation-result-brief",
      path: "automations?job=brief&run=run-9",
      agentId: "ops",
      urgency: "normal",
      requiredScopes: ["operator.read"],
    });
    expect(renderNotificationCopy(intent!, "private")).toEqual({
      title: "Automation result",
      body: "An automation has a new result.",
    });
    expect(renderNotificationCopy(intent!, "identified", { agentName: "Ops" })).toEqual({
      title: "Morning brief",
      body: "New result",
    });
    expect(renderNotificationCopy(intent!, "detailed", { agentName: "Ops" })).toEqual({
      title: "Morning brief",
      body: "Three meetings today, first at 9.",
    });
  });

  it("titles by the display name, else the name, when there is no description", () => {
    expect(intentFor(finished(), job({ displayName: "Daily brief" }))?.identifiedTitle).toBe(
      "Daily brief",
    );
    expect(intentFor(finished(), job())?.identifiedTitle).toBe("morning-brief");
  });

  it("bounds and masks the body", () => {
    const intent = intentFor(
      finished({ summary: `token=sk-abcdefghijklmnopqrstuvwxyz0123456789 ${"word ".repeat(80)}` }),
      job(),
    );
    const body = renderNotificationCopy(intent!, "detailed").body;
    expect(body.length).toBeLessThanOrEqual(170);
    expect(body).not.toContain("sk-abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("reads a command's output past the stream headings", () => {
    const intent = intentFor(
      finished({ summary: "stdout:\n3 new invoices\n\nstderr:\nwarning" }),
      job({ payload: { kind: "command", argv: ["invoices", "--new"] } }),
    );
    expect(renderNotificationCopy(intent!, "detailed").body).toBe("3 new invoices");
  });

  it("opens the session a run delivered into, at its run", () => {
    const sessionKey = "agent:ops:brief";
    const intent = intentFor(finished(), job({ sessionTarget: `session:${sessionKey}` }), [
      sessionKey,
    ]);
    expect(intent).not.toHaveProperty("path");
    expect(intent).toMatchObject({ runAnchor: "run-9", sessionKeys: [sessionKey] });
  });

  it.each([
    ["empty output", finished({ summary: undefined }), job()],
    ["blank output", finished({ summary: " \n\t\n" }), job()],
    ["a silent reply", finished({ deliverySuppressionReason: "silent" }), job()],
    ["a no-change result", finished({ result: { outcome: "no_change" } }), job()],
    ["an automation that is not opted in", finished(), job({ notifyOnResult: undefined })],
    ["no job snapshot", finished(), undefined],
    ["a skipped run", finished({ status: "skipped" }), job()],
  ])("raises nothing for %s", (_case, evt, cronJob) => {
    expect(automationResultNotificationFacts(evt, cronJob)).toBeUndefined();
    expect(intentFor(evt, cronJob)).toBeNull();
  });

  it("leaves a failed run to the scheduled-task-failed alert", () => {
    const evt = finished({ status: "error", error: "boom" });
    expect(automationResultNotificationFacts(evt, job())).toBeUndefined();
    const intent = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "error",
        jobId: "brief",
        runId: "run-9",
        job: { name: "Brief" },
      },
      { agentId: "ops" },
    );
    expect(intent).toMatchObject({
      category: "scheduled-task-failed",
      tag: "openclaw-cron-failed-brief",
      path: "automations?job=brief&run=run-9",
    });
  });
});
