import { randomUUID } from "node:crypto";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureExecutionIdentityAdmissionSink } from "../../audit/execution-identity-admission.js";
import { processExecutionIdentityAdmissionWorkInDatabase } from "../../audit/execution-identity-context.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { prepareCronRunAdmission } from "../../cron/run-admission.js";
import { TEST_SCHEDULED_EXECUTION } from "../../cron/scheduled-occurrence.test-support.js";
import type { CronService } from "../../cron/service.js";
import type { CronServiceDeps } from "../../cron/service/state.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withLocalGatewayRequestScope } from "../local-request-context.js";
import { auditHandlers } from "./audit.js";
import { callCron, createHistoryJob, createReadService } from "./cron-read.test-support.js";

afterEach(() => vi.restoreAllMocks());

const cfg: OpenClawConfig = { logging: { audit: { executionIdentity: true } } };

async function ok(respond: ReturnType<typeof vi.fn>, method: string) {
  const [success, payload, error] = expectDefined(respond.mock.calls[0], method + " response");
  expect(error).toBeUndefined();
  expect(success).toBe(true);
  return payload as Record<string, unknown>;
}

async function inspect(params: Record<string, unknown>) {
  const respond = vi.fn();
  await expectDefined(
    auditHandlers["audit.run.inspect"],
    "audit.run.inspect",
  )({
    params,
    respond,
  } as never);
  return ok(respond, "audit.run.inspect");
}

describe("an automation run's History link", () => {
  it("names the run the automation page resolves, not an inspector run id", async () => {
    await withOpenClawTestState({ layout: "state-only" }, async (state) => {
      setRuntimeConfigSnapshot(cfg);
      const storePath = path.join(state.root, "jobs.json");
      const clearSink = configureExecutionIdentityAdmissionSink((work) => {
        processExecutionIdentityAdmissionWorkInDatabase(work, {
          database: openOpenClawStateDatabase(),
        });
        return true;
      });
      const admittedRunIds: string[] = [];
      // The isolated runner mints its own invocation id for admission (cron/isolated-agent/run.ts).
      const runIsolatedAgentJob = vi.fn<CronServiceDeps["runIsolatedAgentJob"]>(async (params) => {
        const runId = randomUUID();
        const admission = prepareCronRunAdmission({
          scheduledExecution: TEST_SCHEDULED_EXECUTION,
          cfg,
          agentId: "main",
          runId,
          sessionKey: `agent:main:cron:${params.job.id}`,
          jobId: params.job.id,
          deliveryAttemptFence: params.deliveryAttemptFence,
          executionIdentity: params.executionIdentity,
        });
        try {
          await admission.preparedRunAdmission.admit("embedded");
          admittedRunIds.push(runId);
        } finally {
          await admission.finish();
        }
        return { status: "ok" as const, summary: "Digest sent" };
      });
      let cron: CronService | undefined;
      try {
        await withLocalGatewayRequestScope({ deps: {}, getRuntimeConfig: () => cfg }, async () => {
          const base = expectDefined(
            getPluginRuntimeGatewayRequestScope()?.context,
            "local Gateway context",
          );
          cron = createReadService({
            storePath,
            cronEnabled: true,
            defaultAgentId: "main",
            enqueueSystemEvent: vi.fn(),
            runIsolatedAgentJob,
          });
          const context = { ...base, cron, cronStorePath: storePath };
          const added = await ok(
            await callCron(
              context,
              "cron.add",
              createHistoryJob("main", "agent:main:main", "Digest"),
            ),
            "cron.add",
          );
          const id = added.id as string;
          await ok(
            await callCron(context, "cron.run", { id, mode: "force", waitTimeoutMs: 10_000 }),
            "cron.run",
          );
          const runs = await ok(
            await callCron(context, "cron.runs", {
              view: "summary",
              scope: "all",
              limit: 50,
              offset: 0,
              sortDir: "desc",
            }),
            "cron.runs",
          );
          const entry = expectDefined(
            (runs.entries as Array<Record<string, unknown>>)[0],
            "recorded run",
          );
          const runId = expectDefined(entry.runId as string | undefined, "recorded run id");
          expect(admittedRunIds).toHaveLength(1);

          // The inspector has this run: the id the runner admitted resolves.
          expect(await inspect({ runId: admittedRunIds[0] })).toMatchObject({
            run: { runId: admittedRunIds[0], status: "known" },
            identity: { state: "present" },
          });
          // The id History reads from cron.runs is a different id, so the inspector cannot find it.
          expect(runId).not.toBe(admittedRunIds[0]);
          expect(await inspect({ runId })).toMatchObject({
            run: { status: "unknown" },
            identity: { state: "unknown", reasonCode: "run_not_found" },
          });
          // The automation page selects runs by exactly this id.
          const selected = await ok(
            await callCron(context, "cron.runs", { scope: "job", id, runId }),
            "cron.runs by run",
          );
          expect(selected.entries).toEqual([expect.objectContaining({ jobId: id, runId })]);
        });
      } finally {
        clearSink();
        cron?.stop();
        await cron?.waitForIdle();
      }
    });
  });
});
