import type { CronCompactJob } from "../../api/types.ts";
import { hasMissedCronDelivery } from "../../lib/cron-status.ts";
import { automationAttention } from "../../lib/cron/automation-attention.ts";
import { automationGroup } from "../../lib/cron/automation-groups.ts";
import { automationTitle } from "../../lib/cron/automation-title.ts";

export const watchingGroups = ["attention", "active", "paused"] as const;
export type WatchingGroup = (typeof watchingGroups)[number];

export type WatchingNextCheck =
  | { kind: "scheduled"; atMs: number }
  | { kind: "running" | "paused" | "stopped" | "change" | "none" };

export type WatchingOutcome = "ok" | "error" | "skipped" | "notDelivered";

export function groupWatching(
  jobs: readonly CronCompactJob[],
): Record<WatchingGroup, CronCompactJob[]> {
  const groups: Record<WatchingGroup, CronCompactJob[]> = { attention: [], active: [], paused: [] };
  const nowMs = Date.now();
  for (const job of jobs) {
    const group = automationAttention(job, nowMs) ? "attention" : automationGroup(job);
    if (group !== "history") {
      groups[group].push(job);
    }
  }
  const byTitle = (left: CronCompactJob, right: CronCompactJob) =>
    automationTitle(left).title.localeCompare(automationTitle(right).title) ||
    left.id.localeCompare(right.id);
  return {
    attention: groups.attention.toSorted(byTitle),
    active: groups.active.toSorted(byTitle),
    paused: groups.paused.toSorted(byTitle),
  };
}

/** A Needs attention row's status line already says the job is off, so its next check only says
 * that none is scheduled rather than repeating Paused or Stopped beside it. */
export function watchingNextCheck(job: CronCompactJob, group?: WatchingGroup): WatchingNextCheck {
  if (group === "attention" && (job.autoDisabled || !job.enabled)) {
    return { kind: "none" };
  }
  if (job.autoDisabled) {
    return { kind: "stopped" };
  }
  if (!job.enabled) {
    return { kind: "paused" };
  }
  if (job.runningAtMs !== undefined) {
    return { kind: "running" };
  }
  if (job.nextRunAtMs != null) {
    return { kind: "scheduled", atMs: job.nextRunAtMs };
  }
  return { kind: job.trigger ? "change" : "none" };
}

export function watchingLastResult(job: CronCompactJob): {
  outcome: WatchingOutcome | null;
  summary?: string;
  atMs?: number;
} {
  const meaningful = job.lastMeaningfulResult;
  if (job.lastRunAtMs == null && !meaningful) {
    return { outcome: null };
  }
  const failed = job.lastRunStatus === "error";
  const missed = !failed && hasMissedCronDelivery(job);
  const outcome: WatchingOutcome = failed
    ? "error"
    : missed
      ? "notDelivered"
      : job.lastRunStatus === "skipped"
        ? "skipped"
        : "ok";
  const summary = (
    failed ? job.lastRunError : missed ? job.lastDeliveryError : meaningful?.summary
  )?.trim();
  const atMs =
    failed || missed
      ? (job.lastRunAtMs ?? meaningful?.atMs)
      : (meaningful?.atMs ?? job.lastRunAtMs);
  return { outcome, ...(summary ? { summary } : {}), ...(atMs != null ? { atMs } : {}) };
}
