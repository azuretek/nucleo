import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IMessageRpcClient, type createIMessageRpcClient } from "./client.js";
import { monitorIMessageProvider } from "./monitor/monitor-provider.js";
import {
  bySender,
  expectedObservations,
  GUEST,
  OBSERVE_ONLY_CASES,
  observedDecisions,
  observeOnlyConfig,
  OWNER,
  STRANGER,
  UNBOUND,
} from "./monitor/observe-only.test-support.js";
import { sendMessageIMessage } from "./send.js";
import { installIMessageStateRuntimeForTest } from "./test-support/runtime.js";

const createClient = vi.hoisted(() => vi.fn<typeof createIMessageRpcClient>());
const runChannelInboundEvent = vi.hoisted(() =>
  vi.fn(async () => ({ admission: { kind: "handled", reason: "test" }, dispatched: false })),
);
const probePrivateApi = vi.hoisted(() =>
  vi.fn(async () => ({ available: false, v2Ready: false, selectors: {}, rpcMethods: [] })),
);
const pollApprovalReactions = vi.hoisted(() => vi.fn(async () => {}));

// mock-isolation: the stand-in imsg is a real RPC client whose requests are recorded, never spawned.
vi.mock("./client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client.js")>()),
  createIMessageRpcClient: createClient,
}));
vi.mock("openclaw/plugin-sdk/transport-ready-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/transport-ready-runtime")>()),
  waitForTransportReady: vi.fn(async () => {}),
}));
vi.mock("openclaw/plugin-sdk/channel-inbound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/channel-inbound")>()),
  runChannelInboundEvent,
}));
vi.mock("./probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./probe.js")>()),
  probeIMessagePrivateApi: probePrivateApi,
}));
vi.mock("./approval-reaction-poller.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./approval-reaction-poller.js")>()),
  pollPendingIMessageApprovalReactions: pollApprovalReactions,
}));

function imsgRow(index: number) {
  const { row } = OBSERVE_ONLY_CASES[index]!;
  return {
    id: 100 + index,
    guid: `GUID-OBSERVE-${index}`,
    chat_id: index + 1,
    sender: row.sender,
    chat_identifier: row.sender,
    destination_caller_id: OWNER,
    is_from_me: row.fromMe === true,
    is_group: false,
    service: row.service,
    text: row.text,
    created_at: new Date().toISOString(),
  };
}

beforeEach(() => {
  installIMessageStateRuntimeForTest();
  createClient.mockReset();
  runChannelInboundEvent.mockClear();
  probePrivateApi.mockClear();
  pollApprovalReactions.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("observe-only on the imsg transport, with a stand-in imsg", () => {
  it("decides every gate as live, logs one line per message, and dispatches and sends nothing", async () => {
    const cfg = observeOnlyConfig({});
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
    const methods: string[] = [];
    const clientOptions: Array<Parameters<typeof createIMessageRpcClient>[0]> = [];
    createClient.mockImplementation(async (options) => {
      clientOptions.push(options);
      const client = new IMessageRpcClient(options);
      vi.spyOn(client, "request").mockImplementation(async (method: string) => {
        methods.push(method);
        return method === "watch.subscribe" ? { subscription: 1 } : {};
      });
      vi.spyOn(client, "waitForClose").mockImplementation(async () => {
        OBSERVE_ONLY_CASES.forEach((_, index) =>
          options?.onNotification?.({ method: "message", params: { message: imsgRow(index) } }),
        );
        await vi.waitFor(
          () =>
            expect(observedDecisions(runtime.log.mock.calls.map((c) => c[0]))).toHaveLength(
              OBSERVE_ONLY_CASES.length,
            ),
          { timeout: 10_000 },
        );
      });
      vi.spyOn(client, "stop").mockResolvedValue();
      return client;
    });
    const channelRuntime = createPluginRuntimeMock().channel;

    await monitorIMessageProvider({
      channelRuntime,
      scheduler: createTestPluginServiceScheduler(),
      config: cfg,
      runtime,
    });

    const lines = runtime.log.mock.calls.map((c) => String(c[0]));
    expect(observedDecisions(lines).toSorted(bySender)).toMatchObject(
      expectedObservations().toSorted(bySender),
    );
    for (const handle of [OWNER, GUEST, UNBOUND, STRANGER]) {
      expect(lines.filter((line) => line.includes(handle))).toEqual([]);
    }
    expect(runChannelInboundEvent).not.toHaveBeenCalled();
    expect(methods).toEqual(["watch.subscribe"]);
    expect(clientOptions.map((options) => options?.manageBridge)).toEqual([false]);
    expect(probePrivateApi).not.toHaveBeenCalled();
    expect(pollApprovalReactions).not.toHaveBeenCalled();
    expect(channelRuntime.runtimeContexts.register).not.toHaveBeenCalled();
    expect(runtime.error).not.toHaveBeenCalled();

    await expect(sendMessageIMessage(GUEST, "on my way", { config: cfg })).rejects.toThrow(
      /observe-only/,
    );
    expect(createClient).toHaveBeenCalledTimes(1);
  });
});
