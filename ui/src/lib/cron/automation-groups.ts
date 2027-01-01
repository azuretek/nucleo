import type { CronCompactJob } from "../../api/types.ts";
import { hasMissedCronDelivery } from "../cron-status.ts";
import { hasUnrecoveredRunFailure } from "./automation-attention.ts";

export const automationGroups = ["active", "paused", "history"] as const;
export type AutomationGroup = (typeof automationGroups)[number];

/** Failed and stopped automations lead, then those with a result not yet opened in this browser. */
export const automationListGroups = ["attention", "results", ...automationGroups] as const;
export type AutomationListGroup = (typeof automationListGroups)[number];

export function isAutomationFailedOrStopped(job: CronCompactJob): boolean {
  return Boolean(job.autoDisabled) || hasUnrecoveredRunFailure(job);
}

export function isAutomationFailing(job: CronCompactJob): boolean {
  return isAutomationFailedOrStopped(job) || (job.enabled && hasMissedCronDelivery(job));
}

export function automationGroup(job: CronCompactJob): AutomationGroup {
  return job.enabled ? "active" : job.oneShotEnded ? "history" : "paused";
}

export function automationListGroup(
  job: CronCompactJob,
  isResultRead: (jobId: string, atMs: number) => boolean,
): AutomationListGroup {
  const group = automationGroup(job);
  if (group !== "history" && isAutomationFailing(job)) {
    return "attention";
  }
  return !isAutomationFailing(job) &&
    job.lastMeaningfulResult !== undefined &&
    !isResultRead(job.id, job.lastMeaningfulResult.atMs)
    ? "results"
    : group;
}
