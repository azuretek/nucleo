/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createConnectedContext, mountProfilePage } from "./profile-page.test-support.tsx";
import { disconnectedGitHub, mockRpc } from "./profile-rpc.test-support.ts";

// The shell reads users.self when the connection opens and publishes a denial as no self user.
// The Gateway store keeps a denial retryable, so a later reader that asks again sends another read.
it("takes the connection's published denial on its first read and asks again on refresh", async () => {
  const request = mockRpc({
    "users.listModelAccounts": () => ({ profileId: null, accounts: [], links: [] }),
    "users.github.status": () => disconnectedGitHub,
  });
  const harness = createConnectedContext(request as GatewayBrowserClient["request"], null);
  const loadSelfProfile = vi.fn(async () => null);
  (
    harness.context.gateway as { loadSelfProfile: ApplicationContext["gateway"]["loadSelfProfile"] }
  ).loadSelfProfile = loadSelfProfile;
  harness.emitHello(gatewayHelloForMethods([], ["operator.read", "operator.write"]));
  const page = mountProfilePage(harness.context);
  try {
    await waitForSolid(() => expect(page.querySelector(".settings-loading-skeleton")).toBeNull());
    expect(loadSelfProfile).not.toHaveBeenCalled();
    harness.emitEvent({ type: "event", event: "users.prefs.changed", payload: {} });
    await waitForSolid(() => expect(loadSelfProfile).toHaveBeenCalledWith({ refresh: true }));
  } finally {
    page.unmount();
  }
});
