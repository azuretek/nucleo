import { Value } from "typebox/value";
import { afterEach, aroundEach, expect, it, vi } from "vitest";
import { HelloOkSchema } from "../../../../packages/gateway-protocol/src/schema/frames.js";
import { resolveNucleoClientSupport } from "../../../nucleo-client-support.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";

// mock-isolation: Hello completion uses a fixed health snapshot without starting health refreshes.
vi.mock("../health-state.js", () => ({
  buildGatewaySnapshot: vi.fn(() => ({
    presence: [],
    health: {},
    stateVersion: { presence: 1, health: 1 },
  })),
  getHealthCache: vi.fn(() => null),
  getHealthVersion: vi.fn(() => 1),
}));

vi.mock("../../../state/user-profile-list.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../state/user-profile-list.js")>()),
  hasMultipleResidentSessionSharingIdentities: vi.fn(() => false),
}));

vi.mock("../../control-ui-plugin-tabs.js", () => ({
  listControlUiLinkReaders: vi.fn(() => []),
  listControlUiPluginTabs: vi.fn(() => []),
  listControlUiPluginWidgetKinds: vi.fn(() => []),
}));

// mock-isolation: Synthetic attempts must not write to the security event journal.
vi.mock("./connect-auth-security.js", () => ({ emitGatewayAuthSecurityEvent: vi.fn() }));

import { sendGatewayHello } from "./connect-hello.js";

afterEach(() => vi.clearAllMocks());

aroundEach((runTest) =>
  withOpenClawTestState({ label: "ws-nucleo-clients", layout: "state-only" }, runTest),
);

it("advertises the Núcleo app builds it supports in hello-ok.server.clients", async () => {
  const frames: unknown[] = [];
  const connectParams = {
    client: { id: "nucleo-desktop", version: "0.0.1-dev.470", platform: "test", mode: "webchat" },
    role: "operator",
    scopes: ["operator.read"],
  };
  const context = {
    handler: {
      getClient: () => ({
        connect: connectParams,
        presenceKey: "conn-clients",
        socket: { readyState: 1 },
      }),
      isClosed: () => false,
      connId: "conn-clients",
      ingressAttribution: { kind: "direct-local" },
      gatewayMethods: [],
      events: [],
      buildRequestContext: () => ({ broadcast: vi.fn(), publishPresence: vi.fn() }),
      refreshHealthSnapshot: vi.fn(async () => ({})),
      close: vi.fn(),
      advanceHandshakePhase: vi.fn(),
      setCloseCause: vi.fn(),
      logGateway: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
      logHealth: { error: vi.fn() },
    },
    frame: { id: "hello-clients" },
    connectParams,
    configSnapshot: {},
    sendHandshakeErrorResponse: vi.fn(),
    sendFrame: vi.fn(async (frame: unknown) => {
      frames.push(frame);
    }),
    onHelloDelivered: vi.fn(),
    pendingNodePairingCleanup: {},
    releasePendingNodePairingCleanup: vi.fn(async () => undefined),
    runDetachedConnectWork: vi.fn(),
  };
  const state = {
    resolvedAuth: { mode: "token" },
    role: "operator",
    scopes: connectParams.scopes,
    device: null,
    devicePublicKey: null,
    hasTokenAuth: true,
    hasPasswordAuth: false,
    authResult: { ok: true, method: "token" },
    authMethod: "token",
    deviceToken: null,
    bootstrapDeviceTokens: [],
  };

  await sendGatewayHello(context as never, state as never, {});

  const response = frames.find(
    (frame): frame is { ok: boolean; payload: { type: string; server: { clients?: unknown } } } =>
      typeof frame === "object" && frame !== null && "payload" in frame,
  );
  expect(response?.ok).toBe(true);
  expect(response?.payload.type).toBe("hello-ok");
  expect(response?.payload.server.clients).toEqual(resolveNucleoClientSupport());
  expect(Value.Check(HelloOkSchema.properties.server, response?.payload.server)).toBe(true);
});
