import type { CronCompactJob, CronJob } from "../../api/types.ts";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { registerCronEnglish } from "../../i18n/locales/en-cron.ts";
import { redactToolDetail } from "../../lib/browser-redact.ts";
import { automationAttention } from "../../lib/cron/automation-attention.ts";
import { automationTitle } from "../../lib/cron/automation-title.ts";
import { formatCronSchedule } from "../../lib/presenter.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { automationAttentionStatus } from "./automation-attention-copy.ts";

registerEnglishCatalog(registerCronEnglish);
registerEnglishCatalog(registerActivityEnglish);

const MAX_TEXT = 600;

function quoted(value: string): string {
  const text = redactToolDetail(value.trim());
  return JSON.stringify(text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text);
}

function argvText(argv: readonly string[]): string {
  return redactToolDetail(
    argv.map((part) => (/^[\w./:=@%+,-]+$/u.test(part) ? part : JSON.stringify(part))).join(" "),
  );
}

function runsText(row: CronCompactJob, job: CronJob | undefined): string {
  const payload = job?.payload;
  if (!payload) {
    return t("activity.fixPrompt.unreadable");
  }
  switch (payload.kind) {
    case "command": {
      const parts = [t("activity.fixPrompt.runsCommand", { value: argvText(payload.argv) })];
      if (payload.cwd) {
        parts.push(t("activity.fixPrompt.runsCwd", { value: redactToolDetail(payload.cwd) }));
      }
      const env = Object.keys(payload.env ?? {});
      if (env.length > 0) {
        parts.push(t("activity.fixPrompt.runsEnv", { value: env.join(", ") }));
      }
      return parts.join(" ");
    }
    case "script": {
      const lines = payload.script.split("\n");
      return t("activity.fixPrompt.runsScript", {
        count: String(lines.length),
        value: quoted(lines.find((line) => line.trim()) ?? ""),
      });
    }
    case "agentTurn":
      return t("activity.fixPrompt.runsAgentTurn", { value: quoted(payload.message) });
    case "systemEvent":
      return t("activity.fixPrompt.runsSystemEvent", { value: quoted(payload.text) });
    default:
      return t("activity.fixPrompt.runsOther", { value: row.scheduleKind });
  }
}

function scheduleText(row: CronCompactJob, job: CronJob | undefined): string {
  const schedule = job?.schedule ?? row.schedule;
  return schedule ? formatCronSchedule({ schedule }) : row.scheduleKind;
}

function deliveryText(row: CronCompactJob): string {
  const status = row.lastDeliveryStatus ?? t("activity.fixPrompt.unknown");
  const error = row.lastDeliveryError?.trim();
  if (error) {
    return t("activity.fixPrompt.deliveryError", { status, error: quoted(error) });
  }
  return row.deliverySuppressionReason
    ? t("activity.fixPrompt.deliverySuppressed", { status, reason: row.deliverySuppressionReason })
    : status;
}

function failureAlertText(row: CronCompactJob, job: CronJob | undefined): string {
  const config = !job
    ? t("activity.fixPrompt.unknown")
    : job.failureAlert === false
      ? t("activity.fixPrompt.alertOff")
      : job.failureAlert
        ? t("activity.fixPrompt.alertConfigured")
        : t("activity.fixPrompt.alertUnset");
  const last = row.lastFailureNotificationDeliveryStatus;
  return last ? t("activity.fixPrompt.alertLast", { config, status: last }) : config;
}

/** The draft a person reviews before asking their agent to fix an automation. */
export function buildAutomationFixPrompt(
  row: CronCompactJob,
  job: CronJob | undefined,
  nowMs = Date.now(),
): string {
  const line = (key: string, value: string) => t(`activity.fixPrompt.${key}`, { value });
  const title = automationTitle(row);
  const attention = automationAttention(row, nowMs);
  const labels = Object.entries(job?.labels ?? row.labels ?? {});
  const lastRun =
    row.lastRunAtMs == null
      ? t("activity.fixPrompt.never")
      : t("activity.fixPrompt.runAt", {
          time: new Date(row.lastRunAtMs).toISOString(),
          status: row.lastRunStatus ?? t("activity.fixPrompt.unknown"),
        });
  const error = job?.state.lastError ?? row.lastRunError;
  const diagnostics = job?.state.lastDiagnosticSummary;
  const consecutiveErrors = job?.state.consecutiveErrors;
  return [
    t("activity.fixPrompt.intro"),
    "",
    line("title", title.title),
    line("name", row.displayName ? `${row.displayName} (${row.name})` : row.name),
    line("id", row.id),
    line("schedule", scheduleText(row, job)),
    line("runs", runsText(row, job)),
    line(
      "labels",
      labels.length > 0
        ? redactToolDetail(labels.map(([key, value]) => `${key}=${value}`).join(", "))
        : t("activity.fixPrompt.none"),
    ),
    line("enabled", t(row.enabled ? "activity.fixPrompt.yes" : "activity.fixPrompt.no")),
    line("lastRun", lastRun),
    ...(attention ? [line("status", automationAttentionStatus(row, attention, nowMs))] : []),
    // A run's error and diagnostics are its own output, which can quote what the run read, so
    // each stays one quoted, bounded value and never adds lines to the person's request.
    ...(error?.trim() ? [line("error", quoted(error))] : []),
    ...(diagnostics?.trim() ? [line("diagnostics", quoted(diagnostics))] : []),
    ...(consecutiveErrors ? [line("consecutiveErrors", String(consecutiveErrors))] : []),
    line("delivery", deliveryText(row)),
    line("failureAlert", failureAlertText(row, job)),
    t("activity.fixPrompt.quotedOutput"),
    "",
    t("activity.fixPrompt.askHeading"),
    t("activity.fixPrompt.askCause"),
    t("activity.fixPrompt.askNeeded"),
    t("activity.fixPrompt.askFix"),
    t("activity.fixPrompt.askWait"),
  ].join("\n");
}
