/* @vitest-environment jsdom */

import { describe, expect, it, vi } from "vitest";
import { ShellNavigationOwner, type ShellNavigationHost } from "./app-shell-navigation.ts";
import type { ApplicationContext } from "./context.ts";

function shellWith(requireWholeConfig: () => void) {
  const context = {
    basePath: "",
    gateway: { snapshot: { phase: "connected" } },
    chatSubmissions: {},
    runtimeConfig: { requireWholeConfig },
  } as unknown as ApplicationContext;
  const host: ShellNavigationHost = {
    context,
    activeSessionKey: "",
    routeState: {},
    lastWorkspaceLocation: null,
    custodianMinimizeRequestId: 0,
    lastConcreteRouteId: undefined,
    didConsiderNativeRouteRestore: false,
    settingsSearchQuery: "",
    closeNavDrawer: vi.fn(),
    ensureAgentsList: vi.fn(),
  };
  return new ShellNavigationOwner(host);
}

describe("shell navigation and config section reads", () => {
  it("keeps the chat screen on its section read", () => {
    const requireWholeConfig = vi.fn();
    shellWith(requireWholeConfig).updateRouteState({ routeId: "chat" });
    expect(requireWholeConfig).not.toHaveBeenCalled();
  });

  it.each(["config", "sessions", "channels"] as const)(
    "asks for the whole config when the %s screen opens",
    (routeId) => {
      const requireWholeConfig = vi.fn();
      shellWith(requireWholeConfig).updateRouteState({ routeId });
      expect(requireWholeConfig).toHaveBeenCalledOnce();
    },
  );
});
