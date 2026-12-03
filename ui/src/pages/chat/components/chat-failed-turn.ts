import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { html, nothing } from "lit";
import { t } from "../../../i18n/index.ts";

export type FailedTurnAction = "retry" | "cancel";

export type FailedTurnActions = {
  /** Retry or cancel a turn the server was too busy to start. */
  onFailedTurn?: (runId: string, action: FailedTurnAction) => void;
  /** Failed turns that nobody has retried or cancelled yet. */
  openFailedTurnRunIds?: ReadonlySet<string>;
};

/** A turn the server was too busy to start: the message is saved and can be retried once. */
export function readRetryableFailedTurn(message: unknown): string | undefined {
  const entry = asNullableRecord(message);
  const details = asNullableRecord(entry?.details);
  return entry?.customType === "run-failed-before-reply" &&
    details?.retryable === true &&
    typeof details.runId === "string"
    ? details.runId
    : undefined;
}

/** Retryable failed turns, minus the ones a later answer already retried or cancelled. */
export function collectOpenFailedTurnRunIds(messages: readonly unknown[]): ReadonlySet<string> {
  const open = new Set<string>();
  for (const message of messages) {
    const runId = readRetryableFailedTurn(message);
    if (runId) {
      open.add(runId);
      continue;
    }
    const entry = asNullableRecord(message);
    const details = asNullableRecord(entry?.details);
    if (entry?.customType === "run-failed-resolution" && typeof details?.runId === "string") {
      open.delete(details.runId);
    }
  }
  return open;
}

export function renderFailedTurnActions(
  messages: ReadonlyArray<{ message: unknown }>,
  actions: FailedTurnActions,
) {
  const runId = readRetryableFailedTurn(messages.at(-1)?.message);
  const onFailedTurn = actions.onFailedTurn;
  if (!runId || !onFailedTurn || !actions.openFailedTurnRunIds?.has(runId)) {
    return nothing;
  }
  return html`<div class="chat-failed-turn-actions" data-failed-turn=${runId}>
    <button class="btn btn--sm" type="button" @click=${() => onFailedTurn(runId, "retry")}>
      ${t("common.retry")}
    </button>
    <button class="btn btn--sm" type="button" @click=${() => onFailedTurn(runId, "cancel")}>
      ${t("common.cancel")}
    </button>
  </div>`;
}
