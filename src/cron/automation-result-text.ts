/**
 * What an automation's finished run reports as its result, and which line of it a result
 * notification shows. Kept free of runtime dependencies so the Control UI previews a result
 * notification with the rules the Gateway raises it with.
 */
import { stripAutomationResultItems } from "./automation-result-items.js";
import type { CronEvent } from "./types.js";
const QUIET_REPLY_REASONS: ReadonlySet<string> = new Set(["empty", "silent", "heartbeat"]);

export const COMMAND_OUTPUT_HEADINGS: ReadonlySet<string> = new Set([
  "stdout:",
  "stderr:",
  "action-required output preserved:",
]);

/**
 * The most user-visible characters a phone or desktop notification body carries: what a phone
 * lock screen shows of it, so no content is cut that a person could otherwise have read there.
 */
export const NOTIFICATION_PUSH_BODY_MAX = 170;

/** The result text of a finished run, or undefined when it failed, said nothing or saw no change. */
/** The parts of a finished run's event that decide its result. */
export type AutomationRunOutcome = Pick<
  CronEvent,
  "action" | "status" | "deliverySuppressionReason" | "result" | "summary"
>;

/** The same parts as a run history entry carries them, where the suppression reason is free text. */
export type AutomationRunRecord = Omit<AutomationRunOutcome, "deliverySuppressionReason"> & {
  deliverySuppressionReason?: string;
};

export function automationResultText(evt: AutomationRunRecord): string | undefined {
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
  // A result's item-link blocks are markup for the conversation, never part of its text.
  return (summary && stripAutomationResultItems(summary)) || undefined;
}

/** The lines a result notification may show, in order; a command's output headings are skipped. */
export function automationResultNotificationLines(result: string, command: boolean): string[] {
  return result
    .split(/\r?\n/u)
    .filter((line) => !(command && COMMAND_OUTPUT_HEADINGS.has(line.trim())));
}

const MARKDOWN_LINK = /!?\[([^\]\n]*)\]\([^)\n]*\)/gu;
const ANGLE_LINK = /<(?:[a-z][a-z0-9+.-]*:|www\.)[^>\s]*>/giu;
// An address ends before trailing punctuation, so "see www.example.com." keeps its full stop.
const BARE_LINK =
  /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:|tel:|data:|javascript:)[^\s<>"')\]]*[^\s<>"')\].,;:!?]/giu;

/**
 * An automation's output with its links removed. A result notification is built from text the
 * automation produced, which can come from anywhere it read; a link there could pass for one the
 * assistant or Núcleo offers, so the label of a Markdown link stays and every address becomes
 * a plain marker.
 */
export function stripResultLinks(text: string, marker = "[link]"): string {
  return text
    .replace(MARKDOWN_LINK, (_match, label: string) => label.trim() || marker)
    .replace(ANGLE_LINK, marker)
    .replace(BARE_LINK, marker);
}
