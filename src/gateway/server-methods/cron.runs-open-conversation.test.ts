import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
} from "../../config/sessions/session-accessor.js";
import type { CronRunLogEntry } from "../../cron/run-log-types.js";
import type { CronService } from "../../cron/service.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { ensureGatewayOwnerProfile } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { automationRunConversationKey } from "../automation-result-conversation.js";
import { withLocalGatewayRequestScope } from "../local-request-context.js";
import {
  callCron,
  createReadService,
  historyRecord,
  persistRuns,
} from "./cron-read.test-support.js";
import type { GatewayRequestContext } from "./types.js";

afterEach(() => vi.restoreAllMocks());

const brief = {
  name: "morning-brief",
  displayName: "Morning brief",
  agentId: "main",
  enabled: false,
  schedule: { kind: "every", everyMs: 86_400_000 },
  sessionTarget: "isolated",
  wakeMode: "now",
  payload: { kind: "agentTurn", message: "Brief me" },
  delivery: { mode: "none" },
};

const RUN_AT = Date.UTC(2026, 11, 26, 15);
const SECRET = "sk-ant-abcdefghijklmnopqrstuvwxyz";

async function withCron(
  run: (fixture: {
    context: GatewayRequestContext;
    storePath: string;
    jobId: string;
    record: (entry: Partial<CronRunLogEntry> & { runId: string }) => void;
    runIsolatedAgentJob: ReturnType<typeof vi.fn>;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ layout: "state-only" }, async (state) => {
    setRuntimeConfigSnapshot({});
    ensureGatewayOwnerProfile(null);
    const storePath = path.join(state.root, "jobs.json");
    const runIsolatedAgentJob = vi.fn(async () => ({ status: "ok" as const }));
    const enqueueSystemEvent = vi.fn();
    const cron: CronService = createReadService({
      storePath,
      cronEnabled: false,
      defaultAgentId: "main",
      enqueueSystemEvent,
      runIsolatedAgentJob,
    });
    try {
      await withLocalGatewayRequestScope({ deps: {}, getRuntimeConfig: () => ({}) }, async () => {
        const base = expectDefined(
          getPluginRuntimeGatewayRequestScope()?.context,
          "local Gateway context",
        );
        const context = { ...base, cron, cronStorePath: storePath };
        const added = await reply(context, "cron.add", brief);
        const jobId = added.id as string;
        const record = (entry: Partial<CronRunLogEntry> & { runId: string }) =>
          persistRuns([
            historyRecord(
              {
                ts: RUN_AT + 60_000,
                jobId,
                action: "finished",
                runAtMs: RUN_AT,
                ...entry,
              },
              storePath,
              "main",
              entry.runId,
            ),
          ]);
        await run({ context, storePath, jobId, record, runIsolatedAgentJob });
        expect(enqueueSystemEvent).not.toHaveBeenCalled();
      });
    } finally {
      cron.stop();
    }
  });
}

async function reply(
  context: GatewayRequestContext,
  method: string,
  params: Record<string, unknown>,
) {
  const respond = await callCron(context, method, params);
  const [ok, payload, error] = expectDefined(respond.mock.calls[0], method + " response");
  expect(error).toBeUndefined();
  expect(ok).toBe(true);
  return payload as Record<string, unknown>;
}

async function refusal(
  context: GatewayRequestContext,
  params: Record<string, unknown>,
): Promise<{ code?: string; message?: string; details?: unknown }> {
  const respond = await callCron(context, "cron.runs.openConversation", params);
  const [ok, , error] = expectDefined(respond.mock.calls[0], "cron.runs.openConversation response");
  expect(ok).toBe(false);
  return error as { code?: string; message?: string; details?: unknown };
}

async function firstMessageText(sessionKey: string): Promise<string> {
  const entry = expectDefined(loadSessionEntryReadOnly({ agentId: "main", sessionKey }), "entry");
  const events = await loadTranscriptEvents({
    agentId: "main",
    sessionKey,
    sessionId: entry.sessionId,
  });
  const [message] = events.flatMap((event: unknown) =>
    isRecord(event) && event.type === "message" ? [event.message] : [],
  );
  return JSON.stringify(message);
}

describe("cron.runs.openConversation", () => {
  it("opens a successful run's result as a conversation, and the same one again after", async () => {
    await withCron(async ({ context, jobId, record }) => {
      record({ runId: "run-9", status: "ok", summary: "Three meetings today." });
      const opened = await reply(context, "cron.runs.openConversation", {
        id: jobId,
        runId: "run-9",
      });
      const sessionKey = automationRunConversationKey("main", jobId, "run-9");
      expect(opened).toEqual({ agentId: "main", sessionKey, created: true });
      expect(loadSessionEntryReadOnly({ agentId: "main", sessionKey })).toMatchObject({
        displayName: "Morning brief, Sat Dec 26",
        automationResult: { jobId, runId: "run-9", title: "Morning brief" },
        createdActor: { type: "human", source: "profile", id: "gateway-owner" },
      });
      expect(await firstMessageText(sessionKey)).toContain("Three meetings today.");
      expect(
        await reply(context, "cron.runs.openConversation", { id: jobId, runId: "run-9" }),
      ).toEqual({ agentId: "main", sessionKey, created: false });
    });
  });

  it("masks secrets in a successful run's result before it opens as a conversation", async () => {
    await withCron(async ({ context, jobId, record }) => {
      record({ runId: "run-5", status: "ok", summary: "deploy done token=" + SECRET });
      const opened = await reply(context, "cron.runs.openConversation", {
        id: jobId,
        runId: "run-5",
      });
      const text = await firstMessageText(opened.sessionKey as string);
      expect(text).toContain("deploy done");
      expect(text).not.toContain(SECRET);
    });
  });

  it("opens a failed run with its status, error and summary, and runs nothing", async () => {
    await withCron(async ({ context, jobId, record, runIsolatedAgentJob }) => {
      record({
        runId: "run-3",
        status: "error",
        error: "the calendar API answered 503",
        summary: "Fetched the inbox.",
      });
      const opened = await reply(context, "cron.runs.openConversation", {
        id: jobId,
        runId: "run-3",
      });
      const sessionKey = opened.sessionKey as string;
      expect(loadSessionEntryReadOnly({ agentId: "main", sessionKey })?.displayName).toBe(
        "Morning brief failed, Sat Dec 26",
      );
      const text = await firstMessageText(sessionKey);
      expect(text).toContain("**Status:** Error");
      expect(text).toContain("the calendar API answered 503");
      expect(text).toContain("Fetched the inbox.");
      expect(runIsolatedAgentJob).not.toHaveBeenCalled();
    });
  });

  it("refuses a run with no result and a run that is not in the history", async () => {
    await withCron(async ({ context, jobId, record }) => {
      record({ runId: "run-1", status: "ok" });
      expect((await refusal(context, { id: jobId, runId: "run-1" })).message).toMatch(/no result/u);
      expect((await refusal(context, { id: jobId, runId: "run-404" })).message).toMatch(
        /no longer in the automation's history/u,
      );
    });
  });

  it("finds the conversation of a removed automation's run, and opens no new one", async () => {
    await withCron(async ({ context, jobId, record }) => {
      record({ runId: "run-9", status: "ok", summary: "Three meetings today." });
      record({ runId: "run-10", status: "ok", summary: "Two meetings today." });
      const opened = await reply(context, "cron.runs.openConversation", {
        id: jobId,
        runId: "run-9",
      });
      await reply(context, "cron.remove", { id: jobId });
      expect(
        await reply(context, "cron.runs.openConversation", { id: jobId, runId: "run-9" }),
      ).toEqual({ ...opened, created: false });
      const missing = await refusal(context, { id: jobId, runId: "run-10" });
      expect(missing.details).toMatchObject({ code: "CRON_JOB_NOT_FOUND", jobId });
      expect(
        loadSessionEntryReadOnly({
          agentId: "main",
          sessionKey: automationRunConversationKey("main", jobId, "run-10"),
        }),
      ).toBeUndefined();
    });
  });

  it("refuses a request without a run id", async () => {
    await withCron(async ({ context, jobId }) => {
      expect((await refusal(context, { id: jobId })).code).toBe("INVALID_REQUEST");
    });
  });
});
