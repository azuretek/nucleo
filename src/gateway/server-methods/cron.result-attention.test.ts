import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { CronService } from "../../cron/service.js";
import { loadCronStore } from "../../cron/store.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withLocalGatewayRequestScope } from "../local-request-context.js";
import { callCron, createReadService } from "./cron-read.test-support.js";
import type { GatewayRequestContext } from "./types.js";

afterEach(() => vi.restoreAllMocks());

const watchJob = {
  name: "Release watch",
  enabled: false,
  schedule: { kind: "every", everyMs: 60_000 },
  sessionTarget: "main",
  wakeMode: "next-heartbeat",
  payload: { kind: "systemEvent", text: "Check the release" },
};

async function withCron(
  run: (fixture: {
    context: GatewayRequestContext;
    storePath: string;
    reload: () => GatewayRequestContext;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ layout: "state-only" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const storePath = path.join(state.root, "jobs.json");
    const services: CronService[] = [];
    const service = () => {
      const cron = createReadService({
        storePath,
        cronEnabled: false,
        defaultAgentId: "main",
        enqueueSystemEvent: vi.fn(),
        runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
      });
      services.push(cron);
      return cron;
    };
    try {
      await withLocalGatewayRequestScope({ deps: {}, getRuntimeConfig: () => ({}) }, async () => {
        const base = expectDefined(
          getPluginRuntimeGatewayRequestScope()?.context,
          "local Gateway context",
        );
        const contextFor = (cron: CronService) => ({ ...base, cron, cronStorePath: storePath });
        await run({
          context: contextFor(service()),
          storePath,
          reload: () => contextFor(service()),
        });
      });
    } finally {
      for (const cron of services) {
        cron.stop();
      }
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

async function listedJob(context: GatewayRequestContext, compact: boolean) {
  const page = await reply(context, "cron.list", {
    includeDisabled: true,
    includeDeliveryPreviews: false,
    ...(compact ? { compact: true } : {}),
  });
  return (page.jobs as Array<Record<string, unknown>>)[0];
}

describe("automation result attention", () => {
  it("round-trips never and always through add, get, list, update and a store reload", async () => {
    await withCron(async ({ context, storePath, reload }) => {
      const added = await reply(context, "cron.add", { ...watchJob, resultAttention: "always" });
      const id = added.id as string;
      expect(added.resultAttention).toBe("always");
      expect((await reply(context, "cron.get", { id })).resultAttention).toBe("always");
      expect((await listedJob(context, false))?.resultAttention).toBe("always");
      expect((await listedJob(context, true))?.resultAttention).toBe("always");
      const stored = await loadCronStore(storePath);
      expect(stored.jobs.find((job) => job.id === id)?.resultAttention).toBe("always");
      expect((await reply(reload(), "cron.get", { id })).resultAttention).toBe("always");

      const never = await reply(context, "cron.update", {
        id,
        patch: { resultAttention: "never" },
      });
      expect(never.resultAttention).toBe("never");
      expect((await listedJob(reload(), true))?.resultAttention).toBe("never");
    });
  });

  it("stores the flagged default as absent, from add, update or a null clear", async () => {
    await withCron(async ({ context, reload }) => {
      expect(await reply(context, "cron.add", watchJob)).not.toHaveProperty("resultAttention");
      const flagged = await reply(context, "cron.add", { ...watchJob, resultAttention: "flagged" });
      expect(flagged).not.toHaveProperty("resultAttention");
      const id = flagged.id as string;
      await reply(context, "cron.update", { id, patch: { resultAttention: "always" } });
      const back = await reply(context, "cron.update", {
        id,
        patch: { resultAttention: "flagged" },
      });
      expect(back).not.toHaveProperty("resultAttention");
      await reply(context, "cron.update", { id, patch: { resultAttention: "never" } });
      const cleared = await reply(context, "cron.update", { id, patch: { resultAttention: null } });
      expect(cleared).not.toHaveProperty("resultAttention");
      expect(await reply(reload(), "cron.get", { id })).not.toHaveProperty("resultAttention");
    });
  });

  it("refuses a value outside never, flagged and always", async () => {
    await withCron(async ({ context }) => {
      const respond = await callCron(context, "cron.add", {
        ...watchJob,
        resultAttention: "sometimes",
      });
      expect(respond.mock.calls[0]?.[0]).toBe(false);
    });
  });
});
