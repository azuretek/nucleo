import type { CronCompactJob, CronRunResult } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import { registerChatSessionOptionalEnglish } from "../i18n/locales/en-chat-session-optional.ts";
import { registerCronEnglish } from "../i18n/locales/en-cron.ts";
import { patchCronJobDefinition } from "../lib/cron/job-definition.ts";
import { cronRunNotStartedMessage, isCronRunNotStartedNotice } from "../lib/cron/run-feedback.ts";
import {
  watchCronJobDefinition,
  type CronJobObservation,
} from "../lib/cron/watch-job-definition.ts";
import { formatUiError } from "../lib/format-error.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { showToast } from "../lib/toast.ts";
import { confirmCronJobRemoval } from "./confirm-cron-job-removal.ts";

registerEnglishCatalog(registerChatSessionOptionalEnglish);
registerEnglishCatalog(registerCronEnglish);

export type AutomationRowAction = "run" | "toggle" | "edit" | "clone" | "remove";

export type AutomationRowActionTarget = {
  currentJob: () => CronCompactJob | undefined;
  navigate: (search: string) => void;
  onRemoved: () => void;
};

/** Runs one row action against the observed full definition; the Gateway answers each write. */
export async function performAutomationRowAction(
  app: Pick<ApplicationContext, "gateway">,
  action: AutomationRowAction,
  observed: CronJobObservation,
  run: () => Promise<CronRunResult> | undefined,
  target: AutomationRowActionTarget,
): Promise<boolean> {
  const job = observed.job;
  const client = app.gateway.snapshot.client;
  if (!client || !job || !observed.writable) {
    return false;
  }
  const search = "?job=" + encodeURIComponent(job.id);
  const scope = gatewayPresentationScope(app.gateway);
  const isCurrent = () =>
    scope === gatewayPresentationScope(app.gateway) && client === app.gateway.snapshot.client;
  try {
    switch (action) {
      case "edit":
        target.navigate(search + "&tab=settings");
        break;
      case "clone":
        target.navigate(search + "&clone");
        break;
      case "toggle":
        if (!job.enabled && !observed.runnable) {
          return false;
        }
        await patchCronJobDefinition(client, job, { enabled: !job.enabled });
        break;
      case "run": {
        const result = await run();
        if (!result || !isCurrent()) {
          break;
        }
        if (!result.ok || ("ran" in result && !result.ran)) {
          showToast({
            severity: isCronRunNotStartedNotice(result) ? "info" : "error",
            message: cronRunNotStartedMessage(result),
          });
        } else {
          showToast({
            severity: "success",
            message:
              "enqueued" in result && result.enqueued
                ? t("cron.runQueued", { runId: result.runId })
                : t("chat.sessionAutomation.runStarted", { name: job.displayName ?? job.name }),
          });
        }
        break;
      }
      case "remove": {
        if (
          !(await confirmCronJobRemoval(job)) ||
          !isCurrent() ||
          target.currentJob()?.updatedAtMs !== job.updatedAtMs
        ) {
          break;
        }
        await client.request("cron.remove", { id: job.id });
        if (isCurrent()) {
          target.onRemoved();
        }
        break;
      }
    }
  } catch (error) {
    if (isCurrent()) {
      showToast({ severity: "error", message: formatUiError(error) });
    }
  }
  return true;
}

/** A button outside the menu reads the definition when pressed, acts once, and lets it go. */
export async function actOnAutomation(
  app: Pick<ApplicationContext, "gateway">,
  jobId: string,
  action: AutomationRowAction,
  target: AutomationRowActionTarget,
): Promise<boolean> {
  let watch: ReturnType<typeof watchCronJobDefinition> | undefined;
  const observed = await new Promise<CronJobObservation>((resolve) => {
    watch = watchCronJobDefinition(app.gateway, jobId, (state) => {
      if (!state.loading) {
        resolve(state);
      }
    });
  });
  try {
    return await performAutomationRowAction(app, action, observed, () => watch?.run(), target);
  } finally {
    watch?.dispose();
  }
}
