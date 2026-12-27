import { randomUUID } from "node:crypto";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { resolveUserTimezone } from "../agents/date-time.js";
import { makeZeroUsageSnapshot } from "../agents/usage.js";
import type { SessionTranscriptAssistantMessage } from "../config/sessions/transcript.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { automationResultText } from "../cron/automation-result.js";
import { automationTitle } from "../cron/automation-title.js";
import { cronExecutionActor } from "../cron/human-owner.js";
import { createCronExecutionId } from "../cron/run-id.js";
import type { CronEvent, CronJob } from "../cron/types.js";
import { runOutsideCommandProcessScope } from "../process/exec-spawn.js";
import { runWithGatewayDetachedWorkContinuation } from "../process/gateway-work-admission.js";
import { buildAutomationResultSessionKey } from "../sessions/automation-result-session-key.js";
import type { BackgroundSessionResultProvenance } from "../sessions/background-session-result.js";
import {
  AUTOMATION_RESULT_MODEL,
  OPENCLAW_TRANSCRIPT_ARTIFACT_API,
  OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
} from "../shared/transcript-only-openclaw-assistant.js";
import { isNamedOperatorRoleEnforcementEnabled } from "./operator-role-enforcement.js";

export function automationResultConversationText(
  evt: CronEvent,
  job: CronJob | undefined,
): string | undefined {
  const text = job?.resultConversation === true ? automationResultText(evt) : undefined;
  if (!text || job?.payload.kind !== "command") {
    return text;
  }
  const [first, ...rest] = text.split(/\r?\n/u);
  return first?.trim() === "stdout:" ? rest.join("\n").trim() || undefined : text;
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
  nowMs?: number;
}): Promise<string> {
  const { cfg, job, agentId, runId, text } = params;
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
  const message: SessionTranscriptAssistantMessage & {
    openclawAutomation: BackgroundSessionResultProvenance;
  } = {
    role: "assistant",
    content: [{ type: "text", text }],
    api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
    provider: OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
    model: AUTOMATION_RESULT_MODEL,
    usage: makeZeroUsageSnapshot(),
    stopReason: "stop",
    timestamp: nowMs,
    openclawAutomation: { kind: "cron", jobId: job.id, runId, title },
  };
  const { createGatewaySession } = await import("./session-create-service.js");
  const created = await createGatewaySession({
    cfg,
    ...(params.getCurrentConfig ? { getCurrentConfig: params.getCurrentConfig } : {}),
    key: buildAutomationResultSessionKey(agentId, randomUUID()),
    agentId,
    commandSource: "cron",
    operatorRoleActor: { kind: "system" },
    creation: { via: "cron", actor },
    displayName: `${title}, ${shortDate(nowMs, timeZone)}`,
    automationResult: { jobId: job.id, runId, title },
    initialAssistantMessage: { message, idempotencyKey: `automation-result:${job.id}:${runId}` },
  });
  if (!created.ok) {
    throw new Error(created.error.message);
  }
  return created.key;
}

export function openAutomationResultConversation(params: {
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
}): void {
  const { evt, job } = params;
  // Only an automation that opted in has a conversation to skip.
  if (!job || job.resultConversation !== true || evt.action !== "finished") {
    params.publish();
    return;
  }
  const skip = (reason: string) => {
    params.onSkip(reason);
    params.publish();
  };
  const missing = missingResultReason(evt, job);
  const text = automationResultConversationText(evt, job);
  if (missing || !text) {
    skip(missing ?? "the run produced no result text");
    return;
  }
  const runId =
    evt.runId ??
    (evt.runAtMs !== undefined ? createCronExecutionId(evt.jobId, evt.runAtMs) : undefined);
  if (!runId) {
    skip("the run has no id");
    return;
  }
  if (!resolveAutomationResultConversationActor(job, params.cfg)) {
    skip("the automation has no owner on a multi-user Gateway");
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
          text,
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
