import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type { OpenClawConfig } from "../config/config.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { readCronRunHistoryPageForTests } from "../cron/run-history.test-support.js";
import { cronStoreKey } from "../cron/store/key.js";
import type { CronJobCreate } from "../cron/types.js";
import {
  resetGatewayWorkAdmission,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { ensureGatewayOwnerProfile } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { loadCronService, resetGatewayCronMocks } from "./server-cron.test-support.js";
import { callCron } from "./server-methods/cron-read.test-support.js";
import { initializeSessionReadContext } from "./server-methods/sessions-read-cache.test-support.js";
import type { GatewayClient } from "./server-methods/types.js";

const { FIXTURE_COMMAND, fixtureOutput } = vi.hoisted(() => ({
  FIXTURE_COMMAND: "fixture-list",
  fixtureOutput: { stdout: "" },
}));

// mock-isolation: the announce target resolves to a fixture chat; the announce normalizer in
// front of the (suite-mocked) transport stays real.
vi.mock("../cron/isolated-agent/delivery-target.js", async (importOriginal) => {
  const { resolveCronTestDeliveryTarget } = await import("./server-cron.delivery.test-support.js");
  return {
    ...(await importOriginal<typeof import("../cron/isolated-agent/delivery-target.js")>()),
    resolveDeliveryTarget: resolveCronTestDeliveryTarget,
  };
});

// The suite fixture replaces the chat transport and the webhook request with spies.
const transports = async () => ({
  announce: vi.mocked((await import("../cron/delivery.js")).sendCronAnnouncePayloadStrict),
  fetch: vi.mocked((await import("../infra/net/fetch-guard.js")).fetchWithSsrFGuard),
});

// mock-isolation: the fixture command's stdout is supplied here; the command runner, the run's
// settlement, its history, the announce normalizer and the webhook payload stay real.
vi.mock("../process/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../process/exec.js")>();
  return {
    ...actual,
    runCommandWithTimeout: async (
      ...args: Parameters<typeof actual.runCommandWithTimeout>
    ): ReturnType<typeof actual.runCommandWithTimeout> => {
      const [argv] = args;
      if (argv[0] !== FIXTURE_COMMAND) {
        return await actual.runCommandWithTimeout(...args);
      }
      return {
        stdout: fixtureOutput.stdout,
        stderr: "",
        code: 0,
        signal: null,
        killed: false,
        cleanup: "normal",
        termination: "exit",
      };
    },
  };
});

const list = "Shopping list for Saturday\n\n- Oat milk (2 cartons)\n- Bread\n- Apples";
const block =
  "```openclaw-items\n" +
  JSON.stringify({
    items: [
      { key: "milk", line: "- Oat milk (2 cartons)", title: "Buy oat milk" },
      { key: "bread", line: "- Bread", title: "Buy bread" },
    ],
  }) +
  "\n```";
const raw = list + "\n\n" + block + "\n";

const linesWithBlock = (value: unknown) =>
  JSON.stringify(value, null, 1)
    .split("\n")
    .filter((line) => line.includes("openclaw-items"));

const owner = {
  connect: { scopes: ["operator.admin", "operator.read", "operator.write"] },
  authenticatedUserProfile: { profileId: GATEWAY_OWNER_PROFILE_ID },
} as GatewayClient;

function listJob(overrides: Partial<CronJobCreate> = {}): CronJobCreate {
  return {
    name: "saturday-shopping",
    displayName: "Shopping list",
    enabled: true,
    schedule: { kind: "at", at: new Date(1).toISOString() },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "command", argv: [FIXTURE_COMMAND] },
    delivery: { mode: "none" },
    ...overrides,
  } as CronJobCreate;
}

async function withCron(
  run: (fixture: {
    cfg: OpenClawConfig;
    service: ReturnType<typeof loadCronService>;
    runJob: (job: CronJobCreate) => Promise<string>;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ layout: "state-only" }, async (state) => {
    ensureGatewayOwnerProfile(null);
    const cfg = {
      session: { mainKey: "main" },
      cron: { store: path.join(state.root, "cron", "cron.json") },
    } as OpenClawConfig;
    setRuntimeConfigSnapshot(cfg);
    const service = loadCronService(cfg);
    const runJob = async (job: CronJobCreate) => {
      const added = await service.cron.add(job);
      await runWithGatewayIndependentRootWorkAdmission(
        async () => await service.cron.run(added.id, "force"),
        "ws:cron.run",
      );
      await vi.waitFor(() => expect(storedRuns(service, added.id)).toHaveLength(1), {
        timeout: 60_000,
        interval: 5,
      });
      return added.id;
    };
    try {
      await run({ cfg, service, runJob });
    } finally {
      service.cron.stop();
    }
  });
}

function storedRuns(service: ReturnType<typeof loadCronService>, jobId: string) {
  return readCronRunHistoryPageForTests({
    storeKey: cronStoreKey(service.storePath),
    jobId,
    limit: 10,
  }).entries;
}

async function readRuns(
  cfg: OpenClawConfig,
  service: ReturnType<typeof loadCronService>,
  params: Record<string, unknown>,
) {
  const context = createDirectChatContext({
    cron: service.cron,
    cronStorePath: service.storePath,
    getRuntimeConfig: () => cfg,
  });
  await initializeSessionReadContext(context);
  const respond = await callCron(context, "cron.runs", params, { client: owner });
  const [ok, payload] = respond.mock.calls[0] ?? [];
  expect(ok).toBe(true);
  const entries = isRecord(payload) && Array.isArray(payload.entries) ? payload.entries : [];
  return entries as Array<Record<string, unknown>>;
}

describe("result items outside the result conversation", { timeout: 120_000 }, () => {
  beforeEach(() => {
    fixtureOutput.stdout = raw;
    resetGatewayCronMocks();
    resetGatewayWorkAdmission();
  });
  afterEach(() => resetGatewayWorkAdmission());

  it("shows the run history row, run detail and Activity without the items block", async () => {
    await withCron(async ({ cfg, service, runJob }) => {
      const jobId = await runJob(listJob());
      // The record keeps what the run printed, so the Gateway can still read its items.
      expect(storedRuns(service, jobId)[0]).toMatchObject({
        summary: raw.trim(),
        diagnostics: { summary: raw.trim() },
      });
      // Run rows and Activity read the summary view; an opened run reads the full one.
      for (const params of [
        { id: jobId, view: "summary" },
        { id: jobId, view: "full" },
        { scope: "all", view: "summary" },
      ]) {
        const [entry] = await readRuns(cfg, service, params);
        expect(entry).toMatchObject({ jobId, status: "ok", summary: list });
        expect(linesWithBlock(entry)).toEqual([]);
      }
    });
  });

  it("announces the result to a chat without the items block", async () => {
    const { announce } = await transports();
    await withCron(async ({ runJob }) => {
      await runJob(listJob({ delivery: { mode: "announce", channel: "telegram", to: "123" } }));
      await vi.waitFor(() => expect(announce).toHaveBeenCalledOnce());
      const sent: unknown = announce.mock.calls[0]?.[0].payload;
      const payloads = (Array.isArray(sent) ? sent : [sent]) as Array<{ text?: string }>;
      expect(payloads.map((payload) => payload.text)).toEqual([list]);
    });
  });

  it("posts the webhook with its human summary stripped and its machine fields intact", async () => {
    const { fetch } = await transports();
    fetch.mockResolvedValueOnce({
      response: new Response(null, { status: 204 }),
      finalUrl: "https://hooks.example.test/cron",
      release: vi.fn(async () => {}),
    });
    await withCron(async ({ runJob }) => {
      const jobId = await runJob(
        listJob({ delivery: { mode: "webhook", to: "https://hooks.example.test/cron" } }),
      );
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      const request = fetch.mock.calls[0]?.[0] as { init?: { body?: unknown } } | undefined;
      const body = JSON.parse(String(request?.init?.body)) as Record<string, unknown>;
      expect(body).toMatchObject({ jobId, action: "finished", status: "ok", summary: list });
      expect(body.runAtMs).toEqual(expect.any(Number));
      expect(linesWithBlock(body)).toEqual([]);
    });
  });
});
