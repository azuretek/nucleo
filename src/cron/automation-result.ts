import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AutomationResult } from "../../packages/gateway-protocol/src/schema/cron-automation-result.js";
import { parseAutomationResultItems } from "./automation-result-items.js";
import { isAutomationResult } from "./persisted-validators.generated.js";
import type { CronEvent } from "./types.js";

/** A recorded result never settles a yielded turn or outstanding tool work. */
export function hasPendingAutomationContinuation(
  meta:
    | {
        yielded?: boolean;
        continuationPending?: boolean;
        pendingToolCalls?: readonly unknown[];
      }
    | undefined,
): boolean {
  return (
    meta?.yielded === true ||
    meta?.continuationPending === true ||
    (meta?.pendingToolCalls?.length ?? 0) > 0
  );
}

/** Normalize once at the model/stored-history boundary against the wire contract. */
export function parseAutomationResult(value: unknown): AutomationResult | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const result =
    typeof value.summary === "string" ? { ...value, summary: value.summary.trim() } : { ...value };
  return isAutomationResult(result) ? result : undefined;
}

const QUIET_REPLY_REASONS: ReadonlySet<string> = new Set(["empty", "silent", "heartbeat"]);

export const COMMAND_OUTPUT_HEADINGS: ReadonlySet<string> = new Set([
  "stdout:",
  "stderr:",
  "action-required output preserved:",
]);

export type AutomationRunOutcome = Pick<
  CronEvent,
  "action" | "status" | "deliverySuppressionReason" | "result" | "summary"
>;

export function automationResultText(evt: AutomationRunOutcome): string | undefined {
  if (
    evt.action !== "finished" ||
    evt.status !== "ok" ||
    (evt.deliverySuppressionReason !== undefined &&
      QUIET_REPLY_REASONS.has(evt.deliverySuppressionReason)) ||
    evt.result?.outcome === "no_change"
  ) {
    return undefined;
  }
  const summary = evt.summary?.trim();
  return (summary && parseAutomationResultItems(summary).text) || undefined;
}
