import type { CronCompactJob } from "../../api/types.ts";
import { hasMissedCronDelivery } from "../cron-status.ts";

export type AutomationAttentionReason =
  | "failed"
  | "autoDisabled"
  | "notDelivered"
  | "oneShotMissed";

export type AutomationAttentionAlert = "none" | "sent" | "notDelivered";

export type AutomationAttention = {
  reasons: readonly AutomationAttentionReason[];
  atMs?: number;
  alert?: AutomationAttentionAlert;
  summary?: string;
};

type AttentionJob = Pick<
  CronCompactJob,
  | "enabled"
  | "scheduleKind"
  | "schedule"
  | "nextRunAtMs"
  | "runningAtMs"
  | "lastRunAtMs"
  | "lastRunStatus"
  | "lastRunError"
  | "lastRunRecoveredAtMs"
  | "autoDisabled"
  | "lastDeliveryStatus"
  | "lastDeliveryError"
  | "deliverySuppressionReason"
  | "lastFailureNotificationDelivered"
  | "lastFailureNotificationDeliveryStatus"
>;

function oneShotDueAtMs(job: AttentionJob): number | undefined {
  if (job.schedule?.kind !== "at") {
    return undefined;
  }
  const atMs = Date.parse(job.schedule.at);
  return Number.isFinite(atMs) ? atMs : undefined;
}

function failureAlert(job: AttentionJob): AutomationAttentionAlert | undefined {
  if (job.lastFailureNotificationDelivered === true) {
    return "sent";
  }
  switch (job.lastFailureNotificationDeliveryStatus) {
    case "delivered":
      return "sent";
    case "not-delivered":
      return "notDelivered";
    case "unknown":
      return undefined;
    default:
      return "none";
  }
}

/** A failed last run still needs a person unless a later healthy check recovered it. */
export function hasUnrecoveredRunFailure(
  job: Pick<CronCompactJob, "lastRunStatus" | "lastRunRecoveredAtMs">,
): boolean {
  return job.lastRunStatus === "error" && job.lastRunRecoveredAtMs == null;
}

export function automationAttention(
  job: AttentionJob,
  nowMs = Date.now(),
): AutomationAttention | null {
  const reasons: AutomationAttentionReason[] = [];
  const failed = hasUnrecoveredRunFailure(job);
  if (failed) {
    reasons.push("failed");
  }
  if (job.autoDisabled) {
    reasons.push("autoDisabled");
  }
  if (job.enabled && hasMissedCronDelivery(job)) {
    reasons.push("notDelivered");
  }
  const dueAtMs = oneShotDueAtMs(job);
  const pending = job.runningAtMs !== undefined || (job.enabled && job.nextRunAtMs != null);
  if (
    dueAtMs !== undefined &&
    dueAtMs <= nowMs &&
    !pending &&
    !failed &&
    job.lastRunStatus !== "ok"
  ) {
    reasons.push("oneShotMissed");
  }
  if (reasons.length === 0) {
    return null;
  }
  const atMs = reasons.includes("oneShotMissed")
    ? (job.lastRunAtMs ?? dueAtMs)
    : (job.autoDisabled?.atMs ?? job.lastRunAtMs);
  const alert = failed || job.autoDisabled ? failureAlert(job) : undefined;
  const summary = (failed ? job.lastRunError : job.lastDeliveryError)?.trim();
  return {
    reasons,
    ...(atMs != null ? { atMs } : {}),
    ...(alert ? { alert } : {}),
    ...(summary && (failed || reasons.includes("notDelivered")) ? { summary } : {}),
  };
}
