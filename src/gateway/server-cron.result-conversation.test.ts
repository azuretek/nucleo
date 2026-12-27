import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { loadSessionEntryReadOnly } from "../config/sessions/session-accessor.js";
import { waitForCronRunQueue } from "../cron/service/run-queue.js";
import type { CronServiceState } from "../cron/service/state.js";
import { onTimer as onCronTimer } from "../cron/service/timer.test-support.js";
import type { CronJobCreate } from "../cron/types.js";
import {
  resetGatewayWorkAdmission,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { ensureGatewayOwnerProfile } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  cronScriptExecutorMock,
  loadCronService,
  resetGatewayCronMocks,
  runCronIsolatedAgentTurnMock,
} from "./server-cron.test-support.js";

const cronWarnings = vi.hoisted(() => [] as unknown[][]);

const { FIXTURE_COMMAND } = vi.hoisted(() => ({ FIXTURE_COMMAND: "fixture-brief" }));

// mock-isolation: The fixture command's exit is supplied here; the command runner's summary,
// the run's settlement and the result conversation after it stay real. Any other command
// keeps the real launcher.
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
        stdout: argv[1] ?? "",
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

// The Gateway's cron logger is the only place a skipped result conversation is reported.
vi.mock("../logging.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging.js")>();
  return {
    ...actual,
    getChildLogger: (...args: Parameters<typeof actual.getChildLogger>) => {
      const logger = actual.getChildLogger(...args);
      if (!isRecord(args[0]) || args[0].module !== "cron") {
        return logger;
      }
      return new Proxy(logger, {
        get(target, property, receiver) {
          if (property !== "warn") {
            return Reflect.get(target, property, receiver);
          }
          return (...warnArgs: unknown[]) => {
            cronWarnings.push(warnArgs);
            return (target.warn as (...values: unknown[]) => unknown)(...warnArgs);
          };
        },
      });
    },
  };
});

type Broadcast = { event: string; payload: unknown; opts: Record<string, unknown> | undefined };
type Conversation = { agentId: string; sessionKey: string };

const RESULT_WARNING = "cron: result conversation was not opened";

// A job made from the CLI: no creating conversation, no session, delivery none.
function cliJob(overrides: Partial<CronJobCreate> = {}): CronJobCreate {
  return {
    name: "morning-brief-daily",
    displayName: "Morning brief",
    enabled: true,
    schedule: { kind: "at", at: new Date(1).toISOString() },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "command", argv: [FIXTURE_COMMAND, "Three meetings today.\nLunch at noon."] },
    delivery: { mode: "none" },
    notifyOnResult: true,
    resultConversation: true,
    ...overrides,
  } as CronJobCreate;
}

function getCronState(service: ReturnType<typeof loadCronService>): CronServiceState {
  return (service.cron as unknown as { state: CronServiceState }).state;
}

async function withCliCron(
  run: (fixture: {
    service: ReturnType<typeof loadCronService>;
    broadcasts: Broadcast[];
  }) => Promise<void>,
) {
  await withOpenClawTestState({ layout: "state-only" }, async (state) => {
    // A single-user Gateway always has its durable owner profile.
    ensureGatewayOwnerProfile(null);
    const cfg = {
      session: { mainKey: "main" },
      cron: { store: path.join(state.root, "cron", "cron.json") },
    } as OpenClawConfig;
    const broadcasts: Broadcast[] = [];
    const service = loadCronService(cfg, {
      broadcast: (event, payload, opts) => {
        broadcasts.push({ event, payload, opts: opts as Record<string, unknown> | undefined });
      },
    });
    try {
      await run({ service, broadcasts });
    } finally {
      service.cron.stop();
    }
  });
}

// The cron.run RPC runs as an admitted request root, released once the run settles.
async function runByHand(service: ReturnType<typeof loadCronService>, id: string) {
  await runWithGatewayIndependentRootWorkAdmission(
    async () => await service.cron.run(id, "force"),
    "ws:cron.run",
  );
}

async function runOnSchedule(service: ReturnType<typeof loadCronService>) {
  await onCronTimer(getCronState(service));
  await waitForCronRunQueue(getCronState(service));
}

// The finished frame is published only after the conversation was opened or skipped.
async function finishedConversation(
  broadcasts: Broadcast[],
  jobId: string,
): Promise<{ payload: unknown; conversation: Conversation | undefined }> {
  const finished = await vi.waitFor(
    () => {
      const frame = broadcasts.find(
        (entry) =>
          entry.event === "cron" &&
          isRecord(entry.payload) &&
          entry.payload.action === "finished" &&
          entry.payload.jobId === jobId,
      );
      expect(frame).toBeDefined();
      return frame;
    },
    { timeout: 60_000, interval: 5 },
  );
  const result = finished?.opts?.notificationAutomationResult;
  return {
    payload: finished?.payload,
    conversation:
      isRecord(result) && isRecord(result.conversation)
        ? (result.conversation as Conversation)
        : undefined,
  };
}

function resultWarnings() {
  return cronWarnings.filter((args) => args.includes(RESULT_WARNING));
}

function expectResultConversation(
  finished: { payload: unknown; conversation: Conversation | undefined },
  jobId: string,
  ownerId = "gateway-owner",
) {
  const { conversation } = finished;
  const payload = isRecord(finished.payload) ? finished.payload : {};
  expect({ status: payload.status, error: payload.error }).toEqual({
    status: "ok",
    error: undefined,
  });
  expect(resultWarnings()).toEqual([]);
  expect(conversation).toMatchObject({ agentId: "main" });
  const entry = loadSessionEntryReadOnly({
    agentId: "main",
    sessionKey: conversation?.sessionKey ?? "",
  });
  expect(entry).toMatchObject({
    createdVia: "cron",
    createdActor: { type: "human", source: "profile", id: ownerId },
    automationResult: { jobId, title: "Morning brief" },
  });
  expect(entry?.displayName).toMatch(/^Morning brief, /u);
}

// A fresh state opens its session store cold, which takes seconds on a loaded host.
describe("result conversation for a CLI-created automation", { timeout: 120_000 }, () => {
  beforeEach(() => {
    cronWarnings.length = 0;
    resetGatewayCronMocks();
    resetGatewayWorkAdmission();
  });
  afterEach(() => {
    resetGatewayWorkAdmission();
  });

  it.each([
    ["with the Gateway owner profile", { ownerProfileId: "gateway-owner" }],
    ["with no owner at all", {}],
  ])("opens one for a command run by hand (%s)", async (_case, owner) => {
    await withCliCron(async ({ service, broadcasts }) => {
      const job = await service.cron.add(cliJob(owner));
      await runByHand(service, job.id);
      expectResultConversation(await finishedConversation(broadcasts, job.id), job.id);
    });
  });

  it("opens one for a command the schedule runs", async () => {
    await withCliCron(async ({ service, broadcasts }) => {
      const job = await service.cron.add(cliJob({ ownerProfileId: "gateway-owner" }));
      await runOnSchedule(service);
      expectResultConversation(await finishedConversation(broadcasts, job.id), job.id);
    });
  });

  it("opens one for an agent turn run by hand", async () => {
    runCronIsolatedAgentTurnMock.mockResolvedValue({
      status: "ok",
      summary: "Here is your brief.",
    });
    await withCliCron(async ({ service, broadcasts }) => {
      const job = await service.cron.add(
        cliJob({ payload: { kind: "agentTurn", message: "Brief me" } }),
      );
      await runByHand(service, job.id);
      expectResultConversation(await finishedConversation(broadcasts, job.id), job.id);
    });
  });

  it("opens one for a script the schedule runs", async () => {
    cronScriptExecutorMock.mockResolvedValue({
      kind: "completed",
      notify: "Brief is ready.",
      stateChanged: false,
    });
    await withCliCron(async ({ service, broadcasts }) => {
      const job = await service.cron.add(
        cliJob({ payload: { kind: "script", script: "return { notify: 'Brief is ready.' }" } }),
      );
      await runOnSchedule(service);
      expectResultConversation(await finishedConversation(broadcasts, job.id), job.id);
    });
  });

  it("says why when an opted-in run has no result to open", async () => {
    await withCliCron(async ({ service, broadcasts }) => {
      const job = await service.cron.add(
        cliJob({ payload: { kind: "command", argv: [FIXTURE_COMMAND] } }),
      );
      await runByHand(service, job.id);
      expect((await finishedConversation(broadcasts, job.id)).conversation).toBeUndefined();
      expect(resultWarnings()).toEqual([
        [expect.objectContaining({ jobId: job.id, reason: expect.any(String) }), RESULT_WARNING],
      ]);
    });
  });
});
