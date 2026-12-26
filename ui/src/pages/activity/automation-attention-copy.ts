import type { CronCompactJob } from "../../api/types.ts";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import type { AutomationAttention } from "../../lib/cron/automation-attention.ts";
import { createMsFormatter } from "../../lib/format.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";

registerEnglishCatalog(registerActivityEnglish);

const formatDay = createMsFormatter({ month: "short", day: "numeric" });

const turnedOff = {
  "consecutive-failures": "consecutiveFailures",
  "schedule-errors": "scheduleErrors",
  "account-unavailable": "accountUnavailable",
} as const;

function whenText(atMs: number | undefined, nowMs: number): string {
  if (atMs === undefined) {
    return t("activity.attention.recently");
  }
  return new Date(atMs).toDateString() === new Date(nowMs).toDateString()
    ? t("activity.attention.today")
    : t("activity.attention.onDay", { date: formatDay(atMs) });
}

/** One plain sentence from the job's own state, then who was told. */
export function automationAttentionStatus(
  job: Pick<CronCompactJob, "enabled" | "scheduleKind" | "lastRunStatus" | "autoDisabled">,
  attention: AutomationAttention,
  nowMs = Date.now(),
): string {
  const when = whenText(attention.atMs, nowMs);
  const reasons = attention.reasons;
  const status = job.autoDisabled
    ? t(`activity.attention.status.${turnedOff[job.autoDisabled.reason]}`, {
        when,
        count: String(job.autoDisabled.consecutiveErrors),
      })
    : reasons.includes("failed")
      ? t(
          job.enabled
            ? "activity.attention.status.failed"
            : job.scheduleKind === "at"
              ? "activity.attention.status.failedOneShot"
              : "activity.attention.status.failedPaused",
          { when },
        )
      : reasons.includes("oneShotMissed")
        ? t(
            job.lastRunStatus === "skipped"
              ? "activity.attention.status.oneShotSkipped"
              : "activity.attention.status.oneShotMissed",
            { when },
          )
        : t("activity.attention.status.notDelivered", { when });
  return attention.alert ? `${status} ${t(`activity.attention.alert.${attention.alert}`)}` : status;
}
