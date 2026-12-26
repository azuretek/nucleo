// @vitest-environment node
import { expect, it } from "vitest";
import type { CronCompactJob } from "../../api/types.ts";
import { automationAttention } from "./automation-attention.ts";

const now = 1_800_000_000_000;
const due = new Date(now - 14 * 86_400_000).toISOString();

function job(overrides: Partial<CronCompactJob>): CronCompactJob {
  return {
    id: "job",
    name: "job",
    enabled: true,
    updatedAtMs: now,
    nextRunAt: null,
    nextRunAtMs: now + 3_600_000,
    scheduleKind: "cron",
    lastRunAt: null,
    lastRunAtMs: now - 60_000,
    lastRunStatus: "ok",
    lastRunError: null,
    ...overrides,
  } as CronCompactJob;
}

const once = (overrides: Partial<CronCompactJob>) =>
  job({ scheduleKind: "at", schedule: { kind: "at", at: due }, nextRunAtMs: null, ...overrides });

it.each([
  [
    "a one-time command that failed, turned itself off and alerted nobody",
    once({
      enabled: false,
      lastRunStatus: "error",
      lastRunError: "command exited with code 1",
      lastDeliveryStatus: "not-delivered",
      lastFailureNotificationDeliveryStatus: "not-requested",
    }),
    {
      reasons: ["failed"],
      atMs: now - 60_000,
      alert: "none",
      summary: "command exited with code 1",
    },
  ],
  [
    "a recurring job whose last run failed and whose alert was sent",
    job({
      lastRunStatus: "error",
      lastRunError: "Login rejected",
      lastFailureNotificationDeliveryStatus: "delivered",
    }),
    { reasons: ["failed"], atMs: now - 60_000, alert: "sent", summary: "Login rejected" },
  ],
  [
    "a failure whose alert could not be delivered",
    job({ lastRunStatus: "error", lastFailureNotificationDeliveryStatus: "not-delivered" }),
    { reasons: ["failed"], atMs: now - 60_000, alert: "notDelivered" },
  ],
  [
    "a failure whose alert outcome is unknown",
    job({ lastRunStatus: "error", lastFailureNotificationDeliveryStatus: "unknown" }),
    { reasons: ["failed"], atMs: now - 60_000 },
  ],
  [
    "a job turned off after failing in a row",
    job({
      enabled: false,
      lastRunStatus: "error",
      autoDisabled: { reason: "consecutive-failures", atMs: now, consecutiveErrors: 3 },
    }),
    { reasons: ["failed", "autoDisabled"], atMs: now, alert: "none" },
  ],
  [
    "a result that was not delivered",
    job({ lastDeliveryStatus: "not-delivered", lastDeliveryError: "Channel offline" }),
    { reasons: ["notDelivered"], atMs: now - 60_000, summary: "Channel offline" },
  ],
  [
    "a one-time job whose time passed without running",
    once({ enabled: false, lastRunAtMs: null, lastRunStatus: null }),
    { reasons: ["oneShotMissed"], atMs: Date.parse(due) },
  ],
  [
    "a one-time job whose run was skipped",
    once({ enabled: false, lastRunStatus: "skipped", oneShotEnded: true }),
    { reasons: ["oneShotMissed"], atMs: now - 60_000 },
  ],
] as const)("needs attention for %s", (_case, input, expected) => {
  expect(automationAttention(input, now)).toEqual(expected);
});

it.each([
  ["a healthy recurring job", job({})],
  ["a one-time job that succeeded and ended", once({ enabled: false, oneShotEnded: true })],
  [
    "a one-time job still waiting for its time",
    once({
      lastRunAtMs: null,
      lastRunStatus: null,
      schedule: { kind: "at", at: new Date(now + 60_000).toISOString() },
    }),
  ],
  [
    "a one-time job the scheduler is about to run",
    once({ lastRunAtMs: null, lastRunStatus: null, nextRunAtMs: now - 1_000 }),
  ],
  [
    "a one-time job running now",
    once({ enabled: false, lastRunAtMs: null, lastRunStatus: null, runningAtMs: now }),
  ],
  [
    "a paused job whose result was not delivered",
    job({
      enabled: false,
      lastDeliveryStatus: "not-delivered",
      lastDeliveryError: "Channel offline",
    }),
  ],
] as const)("needs nothing for %s", (_case, input) => {
  expect(automationAttention(input, now)).toBeNull();
});
