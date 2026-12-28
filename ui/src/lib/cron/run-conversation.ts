import { readCronJobNotFoundError } from "@openclaw/gateway-protocol/gateway-error-details";
import { createCronExecutionId } from "../../../../src/cron/run-id.js";
import type { CronRunLogEntry } from "../../api/types.ts";
import { selectApplicationSession } from "../../app/agent-selection.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { formatUiError } from "../format-error.ts";
import { t } from "../reactive/i18n.ts";
import {
  resolveSessionPreferredFaceForKey,
  sessionNavigationTarget,
} from "../sessions/route-navigation.ts";
import { showToast } from "../toast.ts";

export type CronRunConversation = { agentId: string; sessionKey: string; created: boolean };

type RunFacts = Pick<
  CronRunLogEntry,
  "jobId" | "runId" | "runAtMs" | "status" | "summary" | "result" | "deliverySuppressionReason"
>;

const QUIET_REPLIES: ReadonlySet<string> = new Set(["empty", "silent", "heartbeat"]);

export function cronRunConversationRunId(entry: RunFacts): string | undefined {
  return (
    entry.runId ??
    (entry.runAtMs !== undefined ? createCronExecutionId(entry.jobId, entry.runAtMs) : undefined)
  );
}

/** A failed run, or a successful one with a result, as the Gateway decides for its conversation. */
export function cronRunOpensConversation(entry: RunFacts): boolean {
  if (!cronRunConversationRunId(entry)) {
    return false;
  }
  if (entry.status === "error") {
    return true;
  }
  return (
    entry.status === "ok" &&
    !QUIET_REPLIES.has(entry.deliverySuppressionReason ?? "") &&
    entry.result?.outcome !== "no_change" &&
    Boolean(entry.summary?.trim())
  );
}

export function showCronRunConversation(
  context: ApplicationContext,
  conversation: Pick<CronRunConversation, "agentId" | "sessionKey">,
  options: { replace?: boolean } = {},
): void {
  const { agentId, sessionKey } = conversation;
  const face = resolveSessionPreferredFaceForKey(context, sessionKey, agentId);
  const target = sessionNavigationTarget({
    context,
    face,
    sessionKey,
    agentId,
    preferenceDerivedFace: true,
    exactKey: true,
  });
  selectApplicationSession({
    selection: context.agentSelection,
    gateway: context.gateway,
    sessionKey,
    agentId,
  });
  if (options.replace) {
    context.replace(face, target.options);
  } else {
    context.navigate(face, target.options);
  }
}

export async function requestCronRunConversation(
  context: ApplicationContext,
  jobId: string,
  runId: string,
): Promise<CronRunConversation | undefined> {
  const client = context.gateway.snapshot.client;
  return client
    ? await client.request<CronRunConversation>("cron.runs.openConversation", { id: jobId, runId })
    : undefined;
}

/** Opens the run's conversation, which the Gateway creates when the run has none yet. */
export async function openCronRunConversation(
  context: ApplicationContext,
  entry: RunFacts,
): Promise<void> {
  const client = context.gateway.snapshot.client;
  const runId = cronRunConversationRunId(entry);
  if (!client || !runId) {
    return;
  }
  const scope = gatewayPresentationScope(context.gateway);
  const isCurrent = () =>
    scope === gatewayPresentationScope(context.gateway) &&
    client === context.gateway.snapshot.client;
  try {
    const conversation = await requestCronRunConversation(context, entry.jobId, runId);
    if (conversation && isCurrent()) {
      showCronRunConversation(context, conversation);
    }
  } catch (error) {
    if (isCurrent()) {
      showToast({
        severity: "error",
        message: readCronJobNotFoundError(error)
          ? t("cron.runEntry.conversationRemoved")
          : formatUiError(error),
      });
    }
  }
}
