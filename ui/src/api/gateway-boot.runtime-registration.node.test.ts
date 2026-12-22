/** @vitest-environment node */
import {
  getGatewaySessionMessageSubscriptionCoordinator,
  PROTOCOL_VERSION,
  releaseGatewaySessionMessageSubscription,
  resetGatewaySessionMessageSubscriptionCoordinator,
} from "@openclaw/gateway-client/browser";
import { afterEach, expect, it, vi } from "vitest";
import { EarlyGateway, provideSessionMessageSubscriptionRuntime } from "./gateway-boot.ts";
import { challengeConnect, useHandshakeHarness } from "./gateway-handshake.test-support.ts";

// On a slow device the dynamic import settles only once the whole application graph has
// settled, seconds after the graph already evaluated this runtime. Model an import that has
// not settled yet.
vi.mock("../lib/sessions/session-message-subscriptions.runtime.ts", () => new Promise(() => {}));

let nextRequestId = 0;
useHandshakeHarness({ randomUUID: () => "registration-request-" + ++nextRequestId });
const href = "http://127.0.0.1:18789/chat/main/test";
const key = "agent:main:test";
const initialHistory = { limit: 80, knownState: {}, maxBytes: 262144, toolResultMaxChars: 2000 };
let boot: EarlyGateway | undefined;
afterEach(() => boot?.client.stop());

it("subscribes the transcript at hello once the application graph has registered the runtime", async () => {
  vi.stubGlobal("location", { href });
  boot = new EarlyGateway(
    { url: "ws://127.0.0.1:18789", token: "synthetic-token" },
    key,
    initialHistory,
    href,
  );
  provideSessionMessageSubscriptionRuntime({
    getGatewaySessionMessageSubscriptionCoordinator,
    releaseGatewaySessionMessageSubscription,
    resetGatewaySessionMessageSubscriptionCoordinator,
  });
  const { ws: socket, connectFrame: connect } = await challengeConnect(boot.client, "test-nonce");
  socket.emitMessage({
    type: "res",
    id: connect.id,
    ok: true,
    payload: { type: "hello-ok", protocol: PROTOCOL_VERSION },
  });
  await vi.waitFor(() =>
    expect(socket.sent.map((value) => JSON.parse(value).method)).toContain(
      "sessions.messages.subscribe",
    ),
  );
});
