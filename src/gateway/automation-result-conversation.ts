import { randomUUID } from "node:crypto";
import { resolveUserTimezone } from "../agents/date-time.js";
import { makeZeroUsageSnapshot } from "../agents/usage.js";
import type { SessionTranscriptAssistantMessage } from "../config/sessions/transcript.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { automationResultText } from "../cron/automation-result.js";
import { automationTitle } from "../cron/automation-title.js";
import { cronExecutionActor } from "../cron/human-owner.js";
import { createCronExecutionId } from "../cron/run-id.js";
import type { CronEvent, CronJob } from "../cron/types.js";
import { buildAutomationResultSessionKey } from "../sessions/automation-result-session-key.js";
import type { BackgroundSessionResultProvenance } from "../sessions/background-session-result.js";
import {
  AUTOMATION_RESULT_MODEL,
  OPENCLAW_TRANSCRIPT_ARTIFACT_API,
  OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
} from "../shared/transcript-only-openclaw-assistant.js";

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
  const nowMs = params.nowMs ?? Date.now();
  const title = automationTitle(job);
  const timeZone = resolveUserTimezone(
    cfg.agents?.defaults?.userTimezone ??
      (job.schedule.kind === "cron" ? job.schedule.tz : undefined),
  );
  const actor = cronExecutionActor(job);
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
    creation: { via: "cron", ...(actor ? { actor } : {}) },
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
  onError: (error: unknown) => void;
}): void {
  const { evt, job } = params;
  const text = automationResultConversationText(evt, job);
  const runId =
    evt.runId ??
    (evt.runAtMs !== undefined ? createCronExecutionId(evt.jobId, evt.runAtMs) : undefined);
  if (!job || !text || !runId) {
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
  void createAutomationResultConversation({
    cfg: params.cfg,
    getCurrentConfig: params.getCurrentConfig,
    job,
    agentId,
    runId,
    text,
  }).then(
    (sessionKey) => params.publish({ agentId, sessionKey }),
    (error: unknown) => {
      params.onError(error);
      params.publish();
    },
  );
}
