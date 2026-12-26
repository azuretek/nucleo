import type { CronCompactJob } from "../../api/types.ts";
import { hasMissedCronDelivery } from "../../lib/cron-status.ts";
import { automationAttention } from "../../lib/cron/automation-attention.ts";
import { automationGroup } from "../../lib/cron/automation-groups.ts";
import { automationTitle } from "../../lib/cron/automation-title.ts";

export const watchingGroups = ["active", "paused"] as const;
export type WatchingGroup = (typeof watchingGroups)[number];

export type WatchingNextCheck =
  | { kind: "scheduled"; atMs: number }
  | { kind: "running" | "paused" | "change" | "none" };

export type WatchingOutcome = "ok" | "skipped" | "notDelivered";

export function groupWatching(
  jobs: readonly CronCompactJob[],
): Record<WatchingGroup, CronCompactJob[]> {
  const groups: Record<WatchingGroup, CronCompactJob[]> = { active: [], paused: [] };
  const nowMs = Date.now();
  for (const job of jobs) {
    const group = automationGroup(job);
    if (group !== "history" && !automationAttention(job, nowMs)) {
      groups[group].push(job);
    }
  }
  const byTitle = (left: CronCompactJob, right: CronCompactJob) =>
    automationTitle(left).title.localeCompare(automationTitle(right).title) ||
    left.id.localeCompare(right.id);
  return {
    active: groups.active.toSorted(byTitle),
    paused: groups.paused.toSorted(byTitle),
  };
}

export function watchingNextCheck(job: CronCompactJob): WatchingNextCheck {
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
  const missed = hasMissedCronDelivery(job);
  const outcome: WatchingOutcome = missed
    ? "notDelivered"
    : job.lastRunStatus === "skipped"
      ? "skipped"
      : "ok";
  const summary = (missed ? job.lastDeliveryError : meaningful?.summary)?.trim();
  const atMs = missed
    ? (job.lastRunAtMs ?? meaningful?.atMs)
    : (meaningful?.atMs ?? job.lastRunAtMs);
  return { outcome, ...(summary ? { summary } : {}), ...(atMs != null ? { atMs } : {}) };
}
