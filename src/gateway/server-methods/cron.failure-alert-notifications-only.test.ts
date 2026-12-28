import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCronTool } from "../../agents/tools/cron-tool.js";
import * as gatewayModule from "../../agents/tools/gateway.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { CronService } from "../../cron/service.js";
import { loadCronStore } from "../../cron/store.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withLocalGatewayRequestScope } from "../local-request-context.js";
import { callCron, createReadService } from "./cron-read.test-support.js";
import type { GatewayRequestContext } from "./types.js";

afterEach(() => vi.restoreAllMocks());

const watcherJob = {
  name: "Hourly watcher",
  enabled: false,
  schedule: { kind: "every", everyMs: 3_600_000 },
  sessionTarget: "isolated",
  wakeMode: "now",
  payload: { kind: "agentTurn", message: "Check the feed" },
};

async function withCron(
  run: (fixture: { context: GatewayRequestContext; storePath: string }) => Promise<void>,
) {
  await withOpenClawTestState({ layout: "state-only" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const storePath = path.join(state.root, "jobs.json");
    const cron: CronService = createReadService({
      storePath,
      cronEnabled: false,
      defaultAgentId: "main",
      enqueueSystemEvent: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    });
    try {
      await withLocalGatewayRequestScope({ deps: {}, getRuntimeConfig: () => ({}) }, async () => {
        const base = expectDefined(
          getPluginRuntimeGatewayRequestScope()?.context,
          "local Gateway context",
        );
        await run({ context: { ...base, cron, cronStorePath: storePath }, storePath });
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

describe("failure alerts sent only as notifications", () => {
  it("round-trips a threshold without a chat through add, get, update and the store", async () => {
    await withCron(async ({ context, storePath }) => {
      const policy = { after: 2, cooldownMs: 600_000, notificationsOnly: true };
      const added = await reply(context, "cron.add", { ...watcherJob, failureAlert: policy });
      const id = added.id as string;
      expect(added.failureAlert).toEqual(policy);
      expect((await reply(context, "cron.get", { id })).failureAlert).toEqual(policy);
      const stored = await loadCronStore(storePath);
      expect(stored.jobs.find((job) => job.id === id)?.failureAlert).toEqual(policy);

      const raised = await reply(context, "cron.update", {
        id,
        patch: { failureAlert: { after: 3 } },
      });
      expect(raised.failureAlert).toEqual({ ...policy, after: 3 });

      const withChat = await reply(context, "cron.update", {
        id,
        patch: { failureAlert: { notificationsOnly: null, channel: "telegram", to: "19098680" } },
      });
      expect(withChat.failureAlert).toEqual({
        after: 3,
        cooldownMs: 600_000,
        channel: "telegram",
        to: "19098680",
      });
    });
  });

  it("refuses a value that is not a boolean", async () => {
    await withCron(async ({ context }) => {
      const respond = await callCron(context, "cron.add", {
        ...watcherJob,
        failureAlert: { after: 2, notificationsOnly: "yes" },
      });
      const [ok, , error] = expectDefined(respond.mock.calls[0], "cron.add response");
      expect(ok).toBe(false);
      expect((error as { code?: string }).code).toBe("INVALID_REQUEST");
    });
  });

  it("lets the automations tool set it", async () => {
    await withCron(async ({ context }) => {
      vi.spyOn(gatewayModule, "callGatewayTool").mockImplementation(
        async <T>(method: string, _options: unknown, params: unknown) => {
          if (!isRecord(params)) {
            throw new Error("automations tool requests require object parameters");
          }
          const respond = await callCron(context, method, params);
          const [ok, payload, error] = expectDefined(respond.mock.calls[0], method + " response");
          if (!ok) {
            throw new Error(error?.message ?? method + " failed");
          }
          return payload as T;
        },
      );
      const tool = createCronTool();
      const added = await tool.execute("threshold-add", {
        action: "add",
        job: { ...watcherJob, failureAlert: { after: 2, notificationsOnly: true } },
      });
      expect(added.details).toMatchObject({
        failureAlert: { after: 2, notificationsOnly: true },
      });
    });
  });
});
