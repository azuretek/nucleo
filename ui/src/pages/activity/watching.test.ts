// @vitest-environment node
import { expect, it } from "vitest";
import type { CronCompactJob } from "../../api/types.ts";
import { automationTitle } from "../../lib/cron/automation-title.ts";
import { groupWatching, watchingLastResult, watchingNextCheck } from "./watching.ts";

const at = 1_800_000_000_000;

function job(overrides: Partial<CronCompactJob>): CronCompactJob {
  return {
    id: "job-prices",
    name: "price-drops",
    enabled: true,
    updatedAtMs: at,
    nextRunAt: null,
    nextRunAtMs: at + 3_600_000,
    scheduleKind: "cron",
    lastRunAt: null,
    lastRunAtMs: at - 60_000,
    lastRunStatus: "ok",
    lastRunError: null,
    ...overrides,
  } as CronCompactJob;
}

it.each([
  [
    "the description, with the display name under it",
    { description: "Price drops on things you bought", displayName: "Price watch" },
    { title: "Price drops on things you bought", name: "Price watch" },
  ],
  [
    "the description, with the job name under it when there is no display name",
    { description: "Price drops on things you bought" },
    { title: "Price drops on things you bought", name: "price-drops" },
  ],
  [
    "the display name alone when there is no description",
    { displayName: "Price watch" },
    { title: "Price watch" },
  ],
  ["the job name alone when there is neither", {}, { title: "price-drops" }],
  [
    "the display name when the description is blank",
    { description: "   ", displayName: "Price watch" },
    { title: "Price watch" },
  ],
] as const)("titles a Watching row by %s", (_case, overrides, expected) => {
  expect(automationTitle(job(overrides))).toEqual(expected);
});

it("groups automations as Needs attention, Active and Paused", () => {
  const failing = job({
    id: "bills",
    name: "bills",
    lastRunStatus: "error",
    lastRunError: "Login rejected",
  });
  const stopped = job({
    id: "stopped",
    name: "stopped",
    enabled: false,
    autoDisabled: { reason: "consecutive-failures", atMs: at, consecutiveErrors: 3 },
  });
  const undelivered = job({
    id: "brief",
    name: "brief",
    lastDeliveryStatus: "not-delivered",
    lastDeliveryError: "Messages channel offline",
  });
  const active = job({ id: "budget", name: "budget" });
  const unread = job({
    id: "clerk",
    name: "clerk",
    lastMeaningfulResult: { outcome: "done", summary: "No reply yet", atMs: at },
  });
  const paused = job({ id: "listings", name: "listings", enabled: false });
  const ended = job({ id: "once", name: "once", enabled: false, oneShotEnded: true });
  expect(groupWatching([active, failing, paused, unread, stopped, ended, undelivered])).toEqual({
    attention: [failing, undelivered, stopped],
    active: [active, unread],
    paused: [paused],
  });
});

it("orders each group by the row title", () => {
  const zebra = job({ id: "z", name: "a-job", description: "Zebra crossing" });
  const apple = job({ id: "a", name: "z-job", description: "Apple prices" });
  expect(groupWatching([zebra, apple]).active).toEqual([apple, zebra]);
});

it.each([
  ["a scheduled check", {}, { kind: "scheduled", atMs: at + 3_600_000 }],
  ["a running check", { runningAtMs: at }, { kind: "running" }],
  ["a paused automation", { enabled: false }, { kind: "paused" }],
  [
    "an automation stopped by failures",
    {
      enabled: false,
      autoDisabled: { reason: "consecutive-failures", atMs: at, consecutiveErrors: 3 },
    },
    { kind: "stopped" },
  ],
  ["a check that waits for a change", { nextRunAtMs: null, trigger: true }, { kind: "change" }],
  ["no next check", { nextRunAtMs: null }, { kind: "none" }],
] as const)("describes the next check for %s", (_case, overrides, expected) => {
  expect(watchingNextCheck(job(overrides as Partial<CronCompactJob>))).toEqual(expected);
});

it.each([
  [
    "a meaningful result",
    { lastMeaningfulResult: { outcome: "done", summary: "2 new listings", atMs: at - 30_000 } },
    { outcome: "ok", summary: "2 new listings", atMs: at - 30_000 },
  ],
  [
    "a failure with its error",
    { lastRunStatus: "error", lastRunError: "Login rejected" },
    { outcome: "error", summary: "Login rejected", atMs: at - 60_000 },
  ],
  [
    "a result that was not delivered",
    { lastDeliveryStatus: "not-delivered", lastDeliveryError: "Messages channel offline" },
    { outcome: "notDelivered", summary: "Messages channel offline", atMs: at - 60_000 },
  ],
  ["a run without a summary", {}, { outcome: "ok", atMs: at - 60_000 }],
  ["an automation that never ran", { lastRunAtMs: null, lastRunStatus: null }, { outcome: null }],
] as const)("describes the last result for %s", (_case, overrides, expected) => {
  expect(watchingLastResult(job(overrides as Partial<CronCompactJob>))).toEqual(expected);
});
