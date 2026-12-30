// Guards the dropped-message diagnostic for configs that set none of the Núcleo
// keys: the line keeps the pinned upstream release's fields.
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import type { waitForTransportReady as WaitForReady } from "openclaw/plugin-sdk/transport-ready-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRuntimeSpies } from "../../test-support/runtime-spies.js";
import type { createIMessageRpcClient, IMessageRpcClient } from "./client.js";
import type { attachIMessageMonitorAbortHandler } from "./monitor/abort-handler.js";
import { monitorIMessageProvider } from "./monitor/monitor-provider.js";
import type { IMessagePayload } from "./monitor/types.js";
import { installIMessageStateRuntimeForTest } from "./test-support/runtime.js";

const waitUntilReady = vi.hoisted(() => vi.fn<typeof WaitForReady>(async () => {}));
const createClient = vi.hoisted(() => vi.fn<typeof createIMessageRpcClient>());
const attachAbortHandler = vi.hoisted(() =>
  vi.fn<typeof attachIMessageMonitorAbortHandler>(() => () => {}),
);

// mock-isolation: readiness is fixture-controlled; no installed Messages transport is probed.
vi.mock("openclaw/plugin-sdk/transport-ready-runtime", () => ({
  waitForTransportReady: waitUntilReady,
}));

// mock-isolation: the monitor reads fixture notifications, never the user's Messages store.
vi.mock("./client.js", () => ({ createIMessageRpcClient: createClient }));

// mock-isolation: abort cleanup is owned by the fixture client instead of a live transport listener.
vi.mock("./monitor/abort-handler.js", () => ({
  attachIMessageMonitorAbortHandler: attachAbortHandler,
}));

beforeEach(() => {
  vi.useFakeTimers();
  installIMessageStateRuntimeForTest();
  waitUntilReady.mockReset().mockResolvedValue(undefined);
  createClient.mockReset();
  attachAbortHandler.mockReset().mockReturnValue(() => {});
});

afterEach(() => vi.useRealTimers());

describe("drop diagnostics on the default transport", () => {
  it("logs upstream's dropped-message line, with no service field", async () => {
    vi.useRealTimers();
    installIMessageStateRuntimeForTest();
    const message: IMessagePayload = {
      id: 43,
      guid: "p:0/parity-43",
      chat_id: 456,
      sender: "+15550001111",
      is_from_me: true,
      is_group: true,
      service: "iMessage",
      text: "private message text",
      created_at: new Date().toISOString(),
    };
    createClient.mockImplementation(
      async (params) =>
        ({
          request: vi.fn(async () => ({ subscription: 1 })),
          waitForClose: vi.fn(async () => {
            params?.onNotification?.({ method: "message", params: { message } });
            await Promise.resolve();
            await Promise.resolve();
          }),
          stop: vi.fn(async () => {}),
        }) as unknown as IMessageRpcClient,
    );
    const runtime = createRuntimeSpies();
    await monitorIMessageProvider({
      channelRuntime: createPluginRuntimeMock().channel,
      scheduler: createTestPluginServiceScheduler(),
      config: {
        channels: {
          imessage: {
            groupPolicy: "allowlist",
            groupAllowFrom: ["+15550001111"],
            accounts: { default: {} },
          },
        },
      },
      runtime,
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    const diagnostics = runtime.log.mock.calls.map(([line]) => String(line));
    expect(diagnostics).toEqual([expect.stringContaining('reason="from me"')]);
    expect(diagnostics[0]).toMatch(/ group=true message_id=/);
    expect(diagnostics[0]).not.toContain("service=");
    expect(diagnostics.join("\n")).not.toContain("observe-only");
  });
});
