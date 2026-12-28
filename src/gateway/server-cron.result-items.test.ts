import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type { OpenClawConfig } from "../config/config.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import type { CronJobCreate } from "../cron/types.js";
import {
  resetGatewayWorkAdmission,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { ensureGatewayOwnerProfile } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  AUTOMATION_ITEM_CREATE_LIMIT,
  admitAutomationItemCreation,
  openAutomationResultItem,
  resetAutomationItemRateLimitForTest,
} from "./automation-result-items.js";
import {
  cronScriptExecutorMock,
  loadCronService,
  resetGatewayCronMocks,
  runCronIsolatedAgentTurnMock,
} from "./server-cron.test-support.js";
import type { GatewayClient } from "./server-methods/types.js";

const { FIXTURE_COMMAND } = vi.hoisted(() => ({ FIXTURE_COMMAND: "fixture-list" }));
const itemWarnings = vi.hoisted(() => [] as unknown[][]);

// mock-isolation: the fixture command's stdout is supplied here; the command runner, the run's
// settlement, the result conversation and the item conversation stay real.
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

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (...args: Parameters<typeof actual.createSubsystemLogger>) => {
      const logger = actual.createSubsystemLogger(...args);
      return new Proxy(logger, {
        get(target, property, receiver) {
          if (property !== "warn") {
            return Reflect.get(target, property, receiver);
          }
          return (...warnArgs: unknown[]) => {
            itemWarnings.push(warnArgs);
            return (target.warn as (...values: unknown[]) => unknown)(...warnArgs);
          };
        },
      });
    },
  };
});

type Broadcast = { event: string; payload: unknown; opts: Record<string, unknown> | undefined };

const list = "Shopping list for Saturday\n\n- Oat milk (2 cartons)\n- Bread\n- Apples";
const milk = {
  key: "milk",
  line: "- Oat milk (2 cartons)",
  title: "Buy oat milk",
  card: {
    text: "The usual brand is out at the corner store.",
    facts: [{ label: "Quantity", value: "2 cartons" }],
  },
};
const bread = { key: "bread", line: "- Bread", title: "Buy bread" };
const withItems = (items: unknown[]) =>
  list + "\n\n```openclaw-items\n" + JSON.stringify({ items }) + "\n```\n";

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
    payload: { kind: "command", argv: [FIXTURE_COMMAND, withItems([milk, bread])] },
    delivery: { mode: "none" },
    notifyOnResult: true,
    resultConversation: true,
    ...overrides,
  } as CronJobCreate;
}

async function withCron(
  run: (fixture: {
    cfg: OpenClawConfig;
    service: ReturnType<typeof loadCronService>;
    broadcasts: Broadcast[];
  }) => Promise<void>,
) {
  await withOpenClawTestState({ layout: "state-only" }, async (state) => {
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
      await run({ cfg, service, broadcasts });
    } finally {
      service.cron.stop();
    }
  });
}

async function runAndOpen(
  service: ReturnType<typeof loadCronService>,
  broadcasts: Broadcast[],
  job: CronJobCreate,
) {
  const added = await service.cron.add(job);
  await runWithGatewayIndependentRootWorkAdmission(
    async () => await service.cron.run(added.id, "force"),
    "ws:cron.run",
  );
  const sessionKey = await vi.waitFor(
    () => {
      const frame = broadcasts.find(
        (entry) =>
          entry.event === "cron" &&
          isRecord(entry.payload) &&
          entry.payload.action === "finished" &&
          entry.payload.jobId === added.id,
      );
      const result = frame?.opts?.notificationAutomationResult;
      const conversation = isRecord(result) ? result.conversation : undefined;
      const key = isRecord(conversation) ? conversation.sessionKey : undefined;
      expect(typeof key).toBe("string");
      return key as string;
    },
    { timeout: 60_000, interval: 5 },
  );
  return { jobId: added.id, sessionKey };
}

async function messagesOf(sessionKey: string) {
  const entry = loadSessionEntryReadOnly({ agentId: "main", sessionKey });
  const events = await loadTranscriptEvents({
    agentId: "main",
    sessionKey,
    sessionId: entry?.sessionId ?? "",
  });
  return events.flatMap((event: unknown) =>
    isRecord(event) && event.type === "message" && isRecord(event.message) ? [event.message] : [],
  );
}

function storedItems(message: Record<string, unknown> | undefined) {
  const marker = isRecord(message?.openclawAutomation) ? message.openclawAutomation : {};
  return (Array.isArray(marker.items) ? marker.items : []) as Array<{ ref: string; key: string }>;
}

describe("result item links", { timeout: 120_000 }, () => {
  beforeEach(() => {
    itemWarnings.length = 0;
    resetGatewayCronMocks();
    resetGatewayWorkAdmission();
    resetAutomationItemRateLimitForTest();
  });
  afterEach(() => resetGatewayWorkAdmission());

  it("runs a command automation that emits two items and opens one", async () => {
    await withCron(async ({ cfg, service, broadcasts }) => {
      const { jobId, sessionKey } = await runAndOpen(service, broadcasts, listJob());
      const [result] = await messagesOf(sessionKey);
      expect(result?.content).toEqual([{ type: "text", text: list }]);
      const items = storedItems(result);
      expect(items.map((item) => item.key)).toEqual(["milk", "bread"]);
      expect(JSON.stringify(result?.openclawDisplayContent)).toContain(
        "- [Oat milk (2 cartons)](/chat?item=" + items[0]!.ref + ")",
      );
      expect(itemWarnings).toEqual([]);

      const agentTurns = runCronIsolatedAgentTurnMock.mock.calls.length;
      const opened = await openAutomationResultItem({ ref: items[0]!.ref, cfg, client: owner });
      expect(opened).toMatchObject({ ok: true, agentId: "main", created: true });
      const itemKey = opened.ok ? opened.sessionKey : "";
      const entry = loadSessionEntryReadOnly({ agentId: "main", sessionKey: itemKey });
      expect(entry).toMatchObject({ displayName: "Buy oat milk", parentSessionKey: sessionKey });
      expect(entry?.automationResult).toBeUndefined();
      expect(entry?.createdVia).not.toBe("cron");
      const conversation = await messagesOf(itemKey);
      expect(conversation).toHaveLength(1);
      expect(conversation[0]).toMatchObject({
        role: "assistant",
        model: "automation-result",
        openclawAutomation: {
          kind: "cron",
          jobId,
          item: { key: "milk", title: "Buy oat milk", sourceSessionKey: sessionKey },
        },
      });
      expect(JSON.stringify(conversation[0]?.content)).toContain("EXTERNAL_UNTRUSTED_CONTENT");
      expect(runCronIsolatedAgentTurnMock.mock.calls.length).toBe(agentTurns);

      const again = await openAutomationResultItem({ ref: items[0]!.ref, cfg, client: owner });
      expect(again).toEqual({ ok: true, agentId: "main", sessionKey: itemKey, created: false });
      expect(await messagesOf(itemKey)).toHaveLength(1);
    });
  });

  it.each([
    [
      "an agent turn",
      { kind: "agentTurn", message: "Make the list" },
      () =>
        runCronIsolatedAgentTurnMock.mockResolvedValue({
          status: "ok",
          summary: withItems([milk]),
        }),
    ],
    [
      "a script",
      { kind: "script", script: "return {}" },
      () =>
        cronScriptExecutorMock.mockResolvedValue({
          kind: "completed",
          notify: withItems([milk]),
          stateChanged: false,
        }),
    ],
  ])("reads the items %s emits", async (_kind, payload, arrange) => {
    arrange();
    await withCron(async ({ service, broadcasts }) => {
      const { sessionKey } = await runAndOpen(
        service,
        broadcasts,
        listJob({ payload } as Partial<CronJobCreate>),
      );
      const [result] = await messagesOf(sessionKey);
      expect(result?.content).toEqual([{ type: "text", text: list }]);
      expect(storedItems(result).map((item) => item.key)).toEqual(["milk"]);
    });
  });

  it("drops an invalid item with one warning naming the job and keeps the result", async () => {
    await withCron(async ({ service, broadcasts }) => {
      const { jobId, sessionKey } = await runAndOpen(
        service,
        broadcasts,
        listJob({
          payload: {
            kind: "command",
            argv: [FIXTURE_COMMAND, withItems([milk, { ...bread, line: "- Not on the list" }])],
          },
        }),
      );
      const [result] = await messagesOf(sessionKey);
      expect(result?.content).toEqual([{ type: "text", text: list }]);
      expect(storedItems(result).map((item) => item.key)).toEqual(["milk"]);
      const warnings = itemWarnings.filter((args) => args[0] === "cron: result items were dropped");
      expect(warnings).toEqual([
        ["cron: result items were dropped", { jobId, kept: 1, dropped: 1 }],
      ]);
      expect(JSON.stringify(warnings)).not.toContain("Oat milk");
    });
  });

  it("says only that an item is not available, for an unknown or archived source", async () => {
    await withCron(async ({ cfg, service, broadcasts }) => {
      const { sessionKey } = await runAndOpen(service, broadcasts, listJob());
      const [result] = await messagesOf(sessionKey);
      const [milkItem, breadItem] = storedItems(result);
      const unknown = await openAutomationResultItem({
        ref: "ZZZZZZZZZZZZZZZZZZZZZZ",
        cfg,
        client: owner,
      });
      const malformed = await openAutomationResultItem({ ref: "../../etc", cfg, client: owner });
      expect(
        await openAutomationResultItem({ ref: milkItem!.ref, cfg, client: owner }),
      ).toMatchObject({
        ok: true,
      });
      const entry = loadSessionEntryReadOnly({ agentId: "main", sessionKey });
      setRuntimeConfigSnapshot(cfg);
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        { ...entry!, archivedAt: Date.now() },
      );
      const archived = await openAutomationResultItem({ ref: breadItem!.ref, cfg, client: owner });
      for (const refused of [unknown, malformed, archived]) {
        expect(refused).toEqual({
          ok: false,
          error: expect.objectContaining({ message: "This item is not available." }),
        });
      }
      expect(JSON.stringify(archived)).not.toContain("Buy bread");
    });
  });

  it("limits how many item conversations one person opens, but always reopens", async () => {
    await withCron(async ({ cfg, service, broadcasts }) => {
      const { sessionKey } = await runAndOpen(service, broadcasts, listJob());
      const [milkItem, breadItem] = storedItems((await messagesOf(sessionKey))[0]);
      const first = await openAutomationResultItem({ ref: milkItem!.ref, cfg, client: owner });
      expect(first).toMatchObject({ ok: true, created: true });
      for (let index = 1; index < AUTOMATION_ITEM_CREATE_LIMIT.count; index++) {
        admitAutomationItemCreation(GATEWAY_OWNER_PROFILE_ID, Date.now());
      }
      const limited = await openAutomationResultItem({ ref: breadItem!.ref, cfg, client: owner });
      expect(limited).toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE", retryable: true },
      });
      expect(
        await openAutomationResultItem({ ref: milkItem!.ref, cfg, client: owner }),
      ).toMatchObject({
        ok: true,
        created: false,
      });
      expect(
        admitAutomationItemCreation(
          GATEWAY_OWNER_PROFILE_ID,
          Date.now() + AUTOMATION_ITEM_CREATE_LIMIT.windowMs + 1,
        ),
      ).toBe(true);
    });
  });
});
