/* @vitest-environment jsdom */

import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { startGatewayPageActivation } from "./gateway-page-activation.ts";
import type { ApplicationGatewayPhase } from "./gateway.ts";

vi.mock("./sw-refresh.runtime.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sw-refresh.runtime.ts")>()),
  refreshControlUiServiceWorker: vi.fn(async () => false),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

function staleClient() {
  return {
    awaitingControlUiUpgrade: false,
    needsWakeReconnect: true,
    needsReachabilityReconnect: false,
    checkInboundSilence: () => {},
    gatewayUrl: "ws://localhost",
  };
}

// One return from the background fires visibilitychange, online and pageshow a few
// milliseconds apart. Each arrives after the previous one's recovery has already run, so
// these signals are not coalesced into one microtask: the replacement client is in flight.
function setupReturn() {
  const visibility = vi.spyOn(document, "visibilityState", "get");
  visibility.mockReturnValue("hidden");
  const snapshot: {
    phase: ApplicationGatewayPhase;
    lastErrorCode: null;
    client: ReturnType<typeof staleClient>;
  } = { phase: "connected", lastErrorCode: null, client: staleClient() };
  const connect = vi.fn(() => {
    // A replacement that has not finished connecting still reads as needing a reconnect.
    snapshot.client = staleClient();
    snapshot.phase = "connecting";
  });
  onTestFinished(
    startGatewayPageActivation({ snapshot, connect, subscribe: () => () => {} }, document, window),
  );
  const settle = () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  return { connect, visibility, snapshot, settle };
}

it("starts one reconnect for the signals of one return to the page", async () => {
  const { connect, visibility, settle } = setupReturn();
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  expect(connect).toHaveBeenCalledOnce();

  window.dispatchEvent(new Event("online"));
  await settle();
  window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  await settle();
  expect(connect).toHaveBeenCalledOnce();
});

it("reconnects again on a later return when the earlier recovery was left connecting", async () => {
  const { connect, visibility, settle } = setupReturn();
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  expect(connect).toHaveBeenCalledTimes(2);
});
