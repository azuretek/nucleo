import type { CronCompactJob } from "../../api/types.ts";

/**
 * An automation is titled by its description, its plain purpose, with its display name (else its
 * job name) beside it; without a description its display name, else its name, is the title.
 * Watching and Needs you share this rule so one automation reads the same in both.
 */
export function automationTitle(
  job: Pick<CronCompactJob, "name" | "displayName" | "description">,
): {
  title: string;
  name?: string;
} {
  const name = job.displayName ?? job.name;
  const description = job.description?.trim();
  return description ? { title: description, name } : { title: name };
}
