import type { CronJob } from "./types.js";

/**
 * An automation is titled by its description, its plain purpose; without one, by its display
 * name, else its name. The Control UI titles automations by the same rule in
 * `ui/src/lib/cron/automation-title.ts`, so a notification names an automation as its views do.
 */
export function automationTitle(
  job: Pick<CronJob, "name" | "displayName" | "description">,
): string {
  return job.description?.trim() || job.displayName || job.name;
}
