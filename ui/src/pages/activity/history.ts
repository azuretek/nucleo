import { flattenMarkdownToPlainText } from "@openclaw/normalization-core/markdown-plain-text";
import { sessionActivityTimestamp } from "../../../../src/shared/session-activity-timestamp.js";
import type { SessionActivityPulse } from "../../../../src/shared/session-types.ts";
import type { CronCompactJob, CronRunLogEntry, GatewaySessionRow } from "../../api/types.ts";
import { automationTitle } from "../../lib/cron/automation-title.ts";
import { activityPulseBucketStart } from "./activity-pulse-window.ts";
import type { ActivityTimeFilter } from "./session-activity.ts";

export const HISTORY_KINDS = ["all", "conversations", "runs"] as const;
export type HistoryKind = (typeof HISTORY_KINDS)[number];
export type HistoryOutcome = "done" | "needsYou" | "failed" | "noChange";
export type HistorySource = "conversation" | "scheduled" | "watch" | "background";

export type HistoryItem =
  | { type: "session"; key: string; at: number; row: GatewaySessionRow }
  | { type: "run"; key: string; at: number; entry: CronRunLogEntry };

export type HistoryDay = { key: string; timestamp: number | null; items: HistoryItem[] };

const WINDOW_MINUTES: Record<Exclude<ActivityTimeFilter, "all">, number> = {
  "24h": 1440,
  "7d": 10080,
  "30d": 43200,
};

export function historyWindowMinutes(time: ActivityTimeFilter): number | null {
  return time === "all" ? null : WINDOW_MINUTES[time];
}

export function historySince(time: ActivityTimeFilter, now: number): number | null {
  const minutes = historyWindowMinutes(time);
  return minutes === null ? null : now - minutes * 60_000;
}

export function sessionOutcome(
  row: GatewaySessionRow,
  waiting: ReadonlySet<string>,
): HistoryOutcome | null {
  if (row.providerReview || waiting.has(row.key)) {
    return "needsYou";
  }
  if (row.hasActiveRun === true || row.status === "running" || row.status === "queued") {
    return null;
  }
  return row.status === "failed" || row.status === "timeout" ? "failed" : "done";
}

export function runOutcome(entry: CronRunLogEntry): HistoryOutcome {
  if (
    entry.status === "error" ||
    (entry.status === "ok" &&
      entry.completionStatus === "failed" &&
      entry.deliveryStatus === "not-delivered")
  ) {
    return "failed";
  }
  if (entry.result?.outcome === "blocked" || entry.result?.outcome === "needs_attention") {
    return "needsYou";
  }
  return entry.status === "skipped" || entry.result?.outcome === "no_change" ? "noChange" : "done";
}

export function runSource(job: Pick<CronCompactJob, "trigger"> | undefined): HistorySource {
  if (!job) {
    return "background";
  }
  return job.trigger ? "watch" : "scheduled";
}

export function runTitle(
  entry: Pick<CronRunLogEntry, "jobId" | "jobName">,
  job: Pick<CronCompactJob, "name" | "displayName" | "description"> | undefined,
): string {
  return job ? automationTitle(job).title : entry.jobName?.trim() || entry.jobId;
}

export function runSummary(entry: CronRunLogEntry): string | undefined {
  const text =
    entry.status === "error"
      ? entry.error
      : ((entry.status === "ok" ? entry.result?.summary : undefined) ?? entry.summary);
  const line = text ? flattenMarkdownToPlainText(text).replace(/\s+/g, " ").trim() : "";
  return line || undefined;
}

export function runConditionFailed(entry: CronRunLogEntry): boolean {
  return entry.status === "error" && entry.triggerFired === false;
}

/** When a run started: the time the Gateway uses to place it in a History window. */
export function runStartedAt(entry: Pick<CronRunLogEntry, "ts" | "runAtMs">): number {
  return entry.runAtMs ?? entry.ts;
}

export function runItemKey(entry: Pick<CronRunLogEntry, "jobId" | "runId" | "ts">): string {
  return `run:${entry.jobId}:${entry.runId ?? entry.ts}`;
}

function oldest(items: readonly HistoryItem[]): number {
  return items.reduce((min, item) => Math.min(min, item.at), Infinity);
}

export function mergeHistory(input: {
  kind: HistoryKind;
  sessions: readonly GatewaySessionRow[];
  sessionsComplete: boolean;
  runs: readonly CronRunLogEntry[];
  runsComplete: boolean;
}): HistoryItem[] {
  const sessions: HistoryItem[] =
    input.kind === "runs"
      ? []
      : input.sessions.map((row) => ({
          type: "session",
          key: `session:${row.key}`,
          at: sessionActivityTimestamp(row),
          row,
        }));
  const runs: HistoryItem[] =
    input.kind === "conversations"
      ? []
      : input.runs.map((entry) => ({
          type: "run",
          key: runItemKey(entry),
          at: runStartedAt(entry),
          entry,
        }));
  // Run pages come newest first by `ts`, and a run starts no later than its `ts`, so a run not
  // read yet started no later than the oldest `ts` read so far.
  const horizon = Math.max(
    sessions.length && !input.sessionsComplete ? oldest(sessions) : -Infinity,
    runs.length && !input.runsComplete
      ? input.runs.reduce((min, entry) => Math.min(min, entry.ts), Infinity)
      : -Infinity,
  );
  return [...sessions, ...runs]
    .filter((item) => item.at >= horizon)
    .toSorted((a, b) => b.at - a.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function dayKey(timestamp: number): string {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function groupHistoryDays(items: readonly HistoryItem[]): HistoryDay[] {
  const days = new Map<string, HistoryDay>();
  for (const item of items) {
    const key = item.at > 0 ? dayKey(item.at) : "unknown";
    const day = days.get(key);
    if (day) {
      day.items.push(item);
    } else {
      days.set(key, {
        key,
        timestamp: key === "unknown" ? null : new Date(item.at).setHours(0, 0, 0, 0),
        items: [item],
      });
    }
  }
  return [...days.values()];
}

export function historyRunBuckets(
  pulse: Pick<SessionActivityPulse, "since" | "until" | "buckets">,
  time: ActivityTimeFilter,
  runs: readonly Pick<CronRunLogEntry, "ts" | "runAtMs">[],
): number[] {
  const starts = pulse.buckets.map((_, index) =>
    time === "24h"
      ? pulse.since + index * 3_600_000
      : activityPulseBucketStart(time, pulse.since, index),
  );
  const counts = pulse.buckets.map(() => 0);
  for (const run of runs) {
    const startedAt = runStartedAt(run);
    if (startedAt < pulse.since || startedAt >= pulse.until) {
      continue;
    }
    let index = starts.length - 1;
    while (index > 0 && starts[index]! > startedAt) {
      index -= 1;
    }
    counts[index]! += 1;
  }
  return counts;
}
