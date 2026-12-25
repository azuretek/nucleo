import type { CronCompactJob } from "../../api/types.ts";
import { hasMissedCronDelivery } from "../../lib/cron-status.ts";
import { automationListGroup } from "../../lib/cron/automation-groups.ts";

export const watchingGroups = ["attention", "active", "paused"] as const;
export type WatchingGroup = (typeof watchingGroups)[number];

export type WatchingNextCheck =
  | { kind: "scheduled"; atMs: number }
  | { kind: "running" | "paused" | "stopped" | "change" | "none" };

export type WatchingOutcome = "ok" | "error" | "skipped" | "notDelivered";

export function watchingTitle(job: CronCompactJob): { title: string; name?: string } {
  const name = job.displayName ?? job.name;
  const description = job.description?.trim();
  return description ? { title: description, name } : { title: name };
}

export function groupWatching(
  jobs: readonly CronCompactJob[],
): Record<WatchingGroup, CronCompactJob[]> {
  const groups: Record<WatchingGroup, CronCompactJob[]> = { attention: [], active: [], paused: [] };
  for (const job of jobs) {
    const group = automationListGroup(job, () => true);
    if (group !== "history" && group !== "results") {
      groups[group].push(job);
    }
  }
  const byTitle = (left: CronCompactJob, right: CronCompactJob) =>
    watchingTitle(left).title.localeCompare(watchingTitle(right).title) ||
    left.id.localeCompare(right.id);
  return {
    attention: groups.attention.toSorted(byTitle),
    active: groups.active.toSorted(byTitle),
    paused: groups.paused.toSorted(byTitle),
  };
}

export function watchingNextCheck(job: CronCompactJob): WatchingNextCheck {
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
