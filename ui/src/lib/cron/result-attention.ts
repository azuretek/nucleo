import type { CronCompactJob } from "../../api/types.ts";

/**
 * Whether an automation's latest result waits on a person, by the automation's own result
 * attention setting. "flagged", the default, is a result the run marked blocked or
 * needs_attention; "always" is any result and "never" is none. Every other result is still read
 * in History and on the automation, so leaving it out of Needs you hides nothing.
 */
export function automationResultNeedsPerson(
  job: Pick<CronCompactJob, "resultAttention" | "lastMeaningfulResult">,
): boolean {
  const result = job.lastMeaningfulResult;
  if (!result) {
    return false;
  }
  switch (job.resultAttention) {
    case "never":
      return false;
    case "always":
      return true;
    default:
      return result.outcome === "blocked" || result.outcome === "needs_attention";
  }
}
