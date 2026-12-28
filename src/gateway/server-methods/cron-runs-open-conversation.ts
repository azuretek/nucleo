import {
  ErrorCodes,
  errorShape,
  validateCronRunsOpenConversationParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { CronRunsOpenConversationParams } from "../../../packages/gateway-protocol/src/schema/cron.js";
import { resolveCronJobEffectiveAgentId } from "../../cron/agent-id.js";
import { cronRunRecordToRunLogEntry } from "../../cron/run-history-detail.js";
import { isInvalidCronRunJobIdError, selectCronRunHistoryPage } from "../../cron/run-history.js";
import { createCronExecutionId } from "../../cron/run-id.js";
import type { CronRunLogEntry } from "../../cron/run-log-types.js";
import { cronStoreKey } from "../../cron/store/key.js";
import {
  readCronRunHistoryCandidates,
  readCronRunHistoryRecords,
} from "../../cron/store/read-only.js";
import {
  automationRunConversationText,
  createAutomationResultConversation,
  findAutomationRunConversation,
  resolveAutomationResultConversationActor,
} from "../automation-result-conversation.js";
import { readCronCallerScope } from "./cron-caller-scope.js";
import {
  assertCronReadCurrent,
  respondCronJobNotFound,
  respondInvalidCronParams,
  scopedCronJobHandler,
} from "./cron-job-access.js";
import { createCronSessionVisibility } from "./cron-visibility.js";
import { emitSessionsChanged } from "./session-change-event.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

type Options = Omit<GatewayRequestHandlerOptions, "params"> & {
  params: CronRunsOpenConversationParams;
};

async function readRun(
  options: Options,
  jobId: string,
): Promise<{ entry: CronRunLogEntry; runId: string; agentId?: string } | undefined> {
  const { context, params } = options;
  const storeKey = context.cron.getStoreKey?.() ?? cronStoreKey(context.cronStorePath);
  const { records } = await readCronRunHistoryCandidates(storeKey, jobId);
  const [selected] = selectCronRunHistoryPage(records, {
    storeKey,
    jobId,
    runId: params.runId,
    limit: 1,
  }).records;
  const [record] = selected ? await readCronRunHistoryRecords(storeKey, [selected.id]) : [];
  assertCronReadCurrent(options);
  const entry = record ? cronRunRecordToRunLogEntry(record) : null;
  if (!entry) {
    return undefined;
  }
  const runId =
    entry.runId ??
    (entry.runAtMs !== undefined ? createCronExecutionId(jobId, entry.runAtMs) : params.runId);
  return { entry, runId, ...(record?.agentId ? { agentId: record.agentId } : {}) };
}

function respondRunNotFound(options: Options) {
  options.respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, "This run is no longer in the automation's history."),
  );
}

async function openForRemovedJob(options: Options, jobId: string): Promise<void> {
  const { client, context, respond } = options;
  // Operator history survives deletion; scoped reads need a live matching owner.
  if (readCronCallerScope(client) || createCronSessionVisibility(client, context).resolve()) {
    respondCronJobNotFound(respond, jobId);
    return;
  }
  const run = await readRun(options, jobId);
  const found =
    run &&
    findAutomationRunConversation({
      agentIds: [run.agentId, context.cron.getDefaultAgentId()].filter(
        (agentId): agentId is string => Boolean(agentId),
      ),
      jobId,
      runId: run.runId,
    });
  if (!found) {
    respondCronJobNotFound(respond, jobId);
    return;
  }
  respond(true, { ...found, created: false }, undefined);
}

const openForJob = scopedCronJobHandler(
  "cron.runs.openConversation",
  validateCronRunsOpenConversationParams,
  async (options, { jobId, job }) => {
    const { client, context, respond } = options;
    const run = await readRun(options, jobId);
    const visibility = createCronSessionVisibility(client, context).resolve();
    if (
      !run ||
      (visibility && run.entry.sessionKey && !visibility(run.entry.sessionKey, job.agentId))
    ) {
      respondRunNotFound(options);
      return;
    }
    const agentId = resolveCronJobEffectiveAgentId(
      job.agentId ? { agentId: job.agentId } : {},
      context.cron.getDefaultAgentId(),
    );
    const existing = findAutomationRunConversation({
      agentIds: run.agentId ? [agentId, run.agentId] : [agentId],
      jobId,
      runId: run.runId,
    });
    if (existing) {
      respond(true, { ...existing, created: false }, undefined);
      return;
    }
    const content = automationRunConversationText(run.entry, job);
    if (!content) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "This run has no result to open as a conversation."),
      );
      return;
    }
    const cfg = context.getRuntimeConfig();
    if (!resolveAutomationResultConversationActor(job, cfg)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "This automation has no owner, so its runs cannot open conversations on a multi-user Gateway.",
        ),
      );
      return;
    }
    const sessionKey = await createAutomationResultConversation({
      cfg,
      getCurrentConfig: context.getRuntimeConfig,
      job,
      agentId,
      runId: run.runId,
      text: content.text,
      ...(content.failed ? { failed: true } : {}),
      runAtMs: run.entry.runAtMs ?? run.entry.ts,
    });
    emitSessionsChanged(context, { agentId, sessionKey, reason: "created" });
    respond(true, { agentId, sessionKey, created: true }, undefined);
  },
  { checkVisibility: true, missingJob: openForRemovedJob },
);

export const cronRunsOpenConversationHandler: typeof openForJob = async (options) => {
  try {
    await openForJob(options);
  } catch (error) {
    if (!isInvalidCronRunJobIdError(error)) {
      throw error;
    }
    respondInvalidCronParams(options.respond, "cron.runs.openConversation", "invalid id");
  }
};
