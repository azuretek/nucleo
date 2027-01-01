import { createHash } from "node:crypto";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { resolveUserTimezone } from "../agents/date-time.js";
import { makeZeroUsageSnapshot } from "../agents/usage.js";
import { loadSessionEntryReadOnly } from "../config/sessions/session-accessor.js";
import type { SessionTranscriptAssistantMessage } from "../config/sessions/transcript.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  type AutomationResultItem,
  parseAutomationResultItems,
} from "../cron/automation-result-items.js";
import { automationResultText, type AutomationRunOutcome } from "../cron/automation-result-text.js";
import { automationTitle } from "../cron/automation-title.js";
import { cronExecutionActor } from "../cron/human-owner.js";
import { createCronExecutionId } from "../cron/run-id.js";
import type { CronEvent, CronJob } from "../cron/types.js";
import { redactToolPayloadText } from "../logging/redact.js";
import { runOutsideCommandProcessScope } from "../process/exec-spawn.js";
import { runWithGatewayDetachedWorkContinuation } from "../process/gateway-work-admission.js";
import { buildAutomationResultSessionKey } from "../sessions/automation-result-session-key.js";
import type { BackgroundSessionResultProvenance } from "../sessions/background-session-result.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../shared/assistant-display-content.js";
import { formatFencedCodeBlock } from "../shared/markdown-code.js";
import {
  AUTOMATION_RESULT_MODEL,
  OPENCLAW_TRANSCRIPT_ARTIFACT_API,
  OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
} from "../shared/transcript-only-openclaw-assistant.js";
import {
  linkAutomationResultLines,
  newAutomationItemRef,
  registerAutomationResultItems,
  reportAutomationResultItemsParse,
} from "./automation-result-items.js";
import { isNamedOperatorRoleEnforcementEnabled } from "./operator-role-enforcement.js";

export function automationResultConversationText(
  evt: AutomationRunOutcome,
  job: CronJob | undefined,
): string | undefined {
  const text = job?.resultConversation === true ? automationResultText(evt) : undefined;
  return job ? maskSecrets(commandOutputText(text, job)) : undefined;
}

// A result is shown to the person and replayed to the model, so secrets are masked as in a failure.
function maskSecrets(text: string | undefined): string | undefined {
  return text ? redactToolPayloadText(text) : text;
}

function commandOutputText(text: string | undefined, job: CronJob): string | undefined {
  if (!text || job.payload.kind !== "command") {
    return text;
  }
  const [first, ...rest] = text.split(/\r?\n/u);
  return first?.trim() === "stdout:" ? rest.join("\n").trim() || undefined : text;
}

/** A recorded run's conversation text: its failure, or its result whether or not the job opted in. */
export function automationRunConversationText(
  run: AutomationRunOutcome & Pick<CronEvent, "error"> & { triggerFired?: boolean },
  job: CronJob,
): { text: string; failed?: true } | undefined {
  const failure = automationFailureConversationText(run);
  if (failure) {
    return { text: failure, failed: true };
  }
  const text = maskSecrets(commandOutputText(automationResultText(run), job));
  return text ? { text } : undefined;
}

/** What a failed run's conversation opens with: the status, error and summary its run page shows. */
export function automationFailureConversationText(
  run: Pick<CronEvent, "status" | "error" | "summary"> & { triggerFired?: boolean },
): string | undefined {
  if (run.status !== "error") {
    return undefined;
  }
  const error = redactToolPayloadText(run.error?.trim() ?? "");
  const summary = redactToolPayloadText(run.summary?.trim() ?? "");
  return [
    run.triggerFired === false ? "**Status:** Condition check failed" : "**Status:** Error",
    ...(error ? ["**Error:**\n" + formatFencedCodeBlock(error, "text")] : []),
    ...(summary ? [summary] : []),
  ].join("\n\n");
}

/** Why an opted-in finished run has no result to open, or undefined when it has one. */
function missingResultReason(evt: CronEvent, job: CronJob): string | undefined {
  if (automationResultConversationText(evt, job)) {
    return undefined;
  }
  if (evt.status !== "ok") {
    return `the run finished with status ${evt.status ?? "unknown"}`;
  }
  if (evt.deliverySuppressionReason !== undefined) {
    return `the run's reply was ${evt.deliverySuppressionReason}`;
  }
  if (evt.result?.outcome === "no_change") {
    return "the run reported no change";
  }
  return "the run produced no result text";
}

/**
 * Who owns an automation's result conversation. A job made by a person carries them; on a
 * single-user Gateway an operator- or CLI-made job without one belongs to the durable owner
 * profile. A multi-user Gateway never guesses an owner.
 */
export function resolveAutomationResultConversationActor(
  job: Parameters<typeof cronExecutionActor>[0],
  cfg: OpenClawConfig,
): ReturnType<typeof cronExecutionActor> {
  const actor = cronExecutionActor(job);
  if (actor) {
    return actor;
  }
  return isNamedOperatorRoleEnforcementEnabled(cfg)
    ? undefined
    : { type: "human", source: "profile", id: GATEWAY_OWNER_PROFILE_ID };
}

/** One conversation per run: the key is derived from the job and the run. */
export function automationRunConversationKey(
  agentId: string,
  jobId: string,
  runId: string,
): string {
  const hex = createHash("sha256").update(jobId).update("\0").update(runId).digest("hex");
  return buildAutomationResultSessionKey(
    agentId,
    [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20, 32),
    ].join("-"),
  );
}

/** The conversation already opened for a run, searched under each agent that may hold it. */
export function findAutomationRunConversation(params: {
  agentIds: readonly string[];
  jobId: string;
  runId: string;
}): { agentId: string; sessionKey: string } | undefined {
  for (const agentId of new Set(params.agentIds)) {
    const sessionKey = automationRunConversationKey(agentId, params.jobId, params.runId);
    if (loadSessionEntryReadOnly({ agentId, sessionKey })) {
      return { agentId, sessionKey };
    }
  }
  return undefined;
}

function shortDate(atMs: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  }).formatToParts(atMs);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("weekday")} ${part("month")} ${part("day")}`;
}

export async function createAutomationResultConversation(params: {
  cfg: OpenClawConfig;
  getCurrentConfig?: () => OpenClawConfig;
  job: CronJob;
  agentId: string;
  runId: string;
  text: string;
  /** The run failed; its title says so. */
  failed?: boolean;
  /** When the run started, for the title; defaults to now. */
  runAtMs?: number;
  items?: readonly AutomationResultItem[];
  nowMs?: number;
}): Promise<string> {
  const { cfg, job, agentId, runId, text } = params;
  const key = automationRunConversationKey(agentId, job.id, runId);
  const exists = () => loadSessionEntryReadOnly({ agentId, sessionKey: key }) !== undefined;
  if (exists()) {
    return key;
  }
  const actor = resolveAutomationResultConversationActor(job, cfg);
  if (!actor) {
    throw new Error("the automation has no owner on a multi-user Gateway");
  }
  const nowMs = params.nowMs ?? Date.now();
  const title = automationTitle(job);
  const timeZone = resolveUserTimezone(
    cfg.agents?.defaults?.userTimezone ??
      (job.schedule.kind === "cron" ? job.schedule.tz : undefined),
  );
  const items = (params.items ?? []).map((item) => ({
    ref: newAutomationItemRef(),
    key: item.key,
    line: item.line,
    title: item.title,
    card: item.card,
  }));
  const message: SessionTranscriptAssistantMessage & {
    openclawAutomation: BackgroundSessionResultProvenance;
  } = {
    role: "assistant",
    content: [{ type: "text", text }],
    ...(items.length > 0
      ? {
          [ASSISTANT_DISPLAY_CONTENT_FIELD]: [
            {
              type: "text",
              text: linkAutomationResultLines(text, items, cfg.gateway?.controlUi?.basePath),
            },
          ],
        }
      : {}),
    api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
    provider: OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
    model: AUTOMATION_RESULT_MODEL,
    usage: makeZeroUsageSnapshot(),
    stopReason: "stop",
    timestamp: nowMs,
    openclawAutomation: {
      kind: "cron",
      jobId: job.id,
      runId,
      title,
      ...(items.length > 0 ? { items } : {}),
    },
  };
  if (items.length > 0) {
    await registerAutomationResultItems({ agentId, sessionKey: key, jobId: job.id, runId, items });
  }
  const day = shortDate(params.runAtMs ?? nowMs, timeZone);
  const { createGatewaySession } = await import("./session-create-service.js");
  const created = await createGatewaySession({
    cfg,
    ...(params.getCurrentConfig ? { getCurrentConfig: params.getCurrentConfig } : {}),
    key,
    agentId,
    commandSource: "cron",
    operatorRoleActor: { kind: "system" },
    creation: { via: "cron", actor },
    displayName: params.failed ? `${title} failed, ${day}` : `${title}, ${day}`,
    automationResult: { jobId: job.id, runId, title },
    initialAssistantMessage: { message, idempotencyKey: `automation-result:${job.id}:${runId}` },
  });
  if (!created.ok) {
    // Two openers of one run race; the one that lost finds the winner's conversation.
    if (exists()) {
      return key;
    }
    throw new Error(created.error.message);
  }
  return created.key;
}

type OpenConversationParams = {
  evt: CronEvent;
  job: CronJob | undefined;
  cfg: OpenClawConfig;
  getCurrentConfig?: () => OpenClawConfig;
  resolveAgentId: (job: CronJob) => string;
  publish: (conversation?: { agentId: string; sessionKey: string }) => void;
  /** A creation that was attempted and failed. */
  onError: (error: unknown) => void;
  /** An opted-in run whose conversation is not opened, with the reason. */
  onSkip: (reason: string) => void;
};

function openInBackground(
  params: OpenConversationParams,
  job: CronJob,
  conversation: { text: string; failed?: boolean; items?: readonly AutomationResultItem[] },
): void {
  const { evt } = params;
  const runId =
    evt.runId ??
    (evt.runAtMs !== undefined ? createCronExecutionId(evt.jobId, evt.runAtMs) : undefined);
  if (!runId) {
    params.onSkip("the run has no id");
    params.publish();
    return;
  }
  if (!resolveAutomationResultConversationActor(job, params.cfg)) {
    params.onSkip("the automation has no owner on a multi-user Gateway");
    params.publish();
    return;
  }
  let agentId: string;
  try {
    agentId = params.resolveAgentId(job);
  } catch (error) {
    params.onError(error);
    params.publish();
    return;
  }
  // The finished event fires inside the run's admitted work and, for a command, inside its
  // process scope; both close as soon as the run settles. The conversation is follow-up work
  // that outlives the run, so it leaves the command's scope and takes its own admission
  // instead of inheriting a root that is gone by the time the session opens.
  void runOutsideCommandProcessScope(() =>
    runWithGatewayDetachedWorkContinuation(
      () =>
        createAutomationResultConversation({
          cfg: params.cfg,
          getCurrentConfig: params.getCurrentConfig,
          job,
          agentId,
          runId,
          text: conversation.text,
          ...(conversation.failed ? { failed: true } : {}),
          ...(conversation.items?.length ? { items: conversation.items } : {}),
        }),
      "cron:result-conversation",
    ),
  ).then(
    (sessionKey) => params.publish({ agentId, sessionKey }),
    (error: unknown) => {
      params.onError(error);
      params.publish();
    },
  );
}

export function openAutomationResultConversation(params: OpenConversationParams): void {
  const { evt, job } = params;
  // Only an automation that opted in has a conversation to skip.
  if (!job || job.resultConversation !== true || evt.action !== "finished") {
    params.publish();
    return;
  }
  const missing = missingResultReason(evt, job);
  const text = automationResultConversationText(evt, job);
  if (missing || !text) {
    params.onSkip(missing ?? "the run produced no result text");
    params.publish();
    return;
  }
  const parsedItems = parseAutomationResultItems(evt.summary?.trim() ?? "");
  reportAutomationResultItemsParse(job.id, parsedItems);
  openInBackground(params, job, { text, items: parsedItems.items });
}

/**
 * A failed run of an opted-in automation opens a conversation seeded with what failed, when the
 * automation's failure-alert policy lets the run's failure notification through.
 */
export function openAutomationFailureConversation(
  params: OpenConversationParams & { notificationHeld: boolean },
): void {
  const { evt, job } = params;
  if (!job || job.resultConversation !== true || evt.action !== "finished") {
    params.publish();
    return;
  }
  const text = automationFailureConversationText(evt);
  if (!text) {
    params.onSkip(`the run finished with status ${evt.status ?? "unknown"}`);
    params.publish();
    return;
  }
  if (params.notificationHeld) {
    params.onSkip("the automation's failure alert policy held this failed run");
    params.publish();
    return;
  }
  openInBackground(params, job, { text, failed: true });
}
