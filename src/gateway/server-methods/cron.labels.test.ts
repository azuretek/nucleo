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

const digestJob = {
  name: "Nightly digest",
  enabled: false,
  schedule: { kind: "every", everyMs: 60_000 },
  sessionTarget: "main",
  wakeMode: "next-heartbeat",
  payload: { kind: "systemEvent", text: "Summarize the day" },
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

async function rejection(
  context: GatewayRequestContext,
  method: string,
  params: Record<string, unknown>,
) {
  const respond = await callCron(context, method, params);
  const [ok, , error] = expectDefined(respond.mock.calls[0], method + " response");
  expect(ok).toBe(false);
  return error as { code?: string; message?: string };
}

async function listedJob(context: GatewayRequestContext, compact: boolean) {
  const page = await reply(context, "cron.list", {
    includeDisabled: true,
    includeDeliveryPreviews: false,
    ...(compact ? { compact: true } : {}),
  });
  return (page.jobs as Array<Record<string, unknown>>)[0];
}

describe("automation labels", () => {
  it("round-trips through add, get, list, update and a store reload", async () => {
    await withCron(async ({ context, storePath, reload }) => {
      const added = await reply(context, "cron.add", {
        ...digestJob,
        labels: { team: "ops", "tier.level": "two" },
      });
      const id = added.id as string;
      expect(added.labels).toEqual({ team: "ops", "tier.level": "two" });
      expect((await reply(context, "cron.get", { id })).labels).toEqual({
        team: "ops",
        "tier.level": "two",
      });
      expect((await listedJob(context, false))?.labels).toEqual({
        team: "ops",
        "tier.level": "two",
      });
      expect((await listedJob(context, true))?.labels).toEqual({
        team: "ops",
        "tier.level": "two",
      });

      const replaced = await reply(context, "cron.update", {
        id,
        patch: { labels: { team: "platform" } },
      });
      expect(replaced.labels).toEqual({ team: "platform" });

      const stored = await loadCronStore(storePath);
      expect(stored.jobs.find((job) => job.id === id)?.labels).toEqual({ team: "platform" });
      expect((await reply(reload(), "cron.get", { id })).labels).toEqual({ team: "platform" });

      const cleared = await reply(context, "cron.update", { id, patch: { labels: null } });
      expect(cleared).not.toHaveProperty("labels");
      expect(await reply(reload(), "cron.get", { id })).not.toHaveProperty("labels");
    });
  });

  it.each([
    [
      "more than 32 labels",
      Object.fromEntries(Array.from({ length: 33 }, (_, i) => ["k" + i, "v"])),
    ],
    ["an uppercase key", { Team: "ops" }],
    ["a key starting with a digit", { "1team": "ops" }],
    ["a key longer than 63 characters", { ["k" + "a".repeat(63)]: "ops" }],
    ["a key with a space", { "team name": "ops" }],
    ["a value with a newline", { team: "ops\nplatform" }],
    ["a value with a carriage return", { team: "ops\rplatform" }],
    ["a value longer than 256 characters", { team: "v".repeat(257) }],
    ["a non-string value", { team: 7 }],
  ])("rejects %s on add and update without a mutation", async (_case, labels) => {
    await withCron(async ({ context }) => {
      const addError = await rejection(context, "cron.add", { ...digestJob, labels });
      expect(addError.code).toBe("INVALID_REQUEST");
      expect(addError.message).toContain("labels");
      expect(await listedJob(context, false)).toBeUndefined();

      const added = await reply(context, "cron.add", { ...digestJob, labels: { team: "ops" } });
      const updateError = await rejection(context, "cron.update", {
        id: added.id,
        patch: { labels },
      });
      expect(updateError.code).toBe("INVALID_REQUEST");
      expect(updateError.message).toContain("labels");
      expect((await reply(context, "cron.get", { id: added.id })).labels).toEqual({ team: "ops" });
    });
  });

  it("accepts the largest allowed labels", async () => {
    await withCron(async ({ context }) => {
      const labels = Object.fromEntries(
        Array.from({ length: 32 }, (_, i) => [
          "k" + String(i).padStart(2, "0") + "a".repeat(60),
          "v".repeat(256),
        ]),
      );
      const added = await reply(context, "cron.add", { ...digestJob, labels });
      expect(added.labels).toEqual(labels);
    });
  });

  it("lets the automations tool set, read and replace labels", async () => {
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
      const added = await tool.execute("labels-add", {
        action: "add",
        job: { ...digestJob, labels: { team: "ops" } },
      });
      const id = expectDefined(
        isRecord(added.details) ? (added.details.id as string | undefined) : undefined,
        "added automation id",
      );
      expect(added.details).toMatchObject({ labels: { team: "ops" } });
      await tool.execute("labels-update", {
        action: "update",
        id,
        job: { labels: { team: "platform", "on-call": "weekdays" } },
      });
      const got = await tool.execute("labels-get", { action: "get", id });
      expect(got.details).toMatchObject({ labels: { team: "platform", "on-call": "weekdays" } });
      const listed = await tool.execute("labels-list", { action: "list", includeDisabled: true });
      expect(listed.details).toMatchObject({
        jobs: [
          expect.objectContaining({ id, labels: { team: "platform", "on-call": "weekdays" } }),
        ],
      });
    });
  });
});
