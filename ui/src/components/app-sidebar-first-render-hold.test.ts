/* @vitest-environment jsdom */
import { describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import {
  createContext,
  createGatewayHarness,
  createSessionsHarness,
  mountSidebarContext,
} from "../test-helpers/app-sidebar.ts";
import "../test-helpers/app-sidebar-suite.ts";
import { getAppSidebarOwner } from "./app-sidebar.tsx";

describe("sidebar held for the opened chat", () => {
  it("builds no sidebar owner or view while held, and mounts both on release", async () => {
    const gateway = createGatewayHarness({} as GatewayBrowserClient);
    const sessions = createSessionsHarness("main", ["agent:main:main"]);
    const context = createContext(gateway.gateway, sessions.sessions);
    context.connectionBootstrap.holdSidebar();
    const mounted = mountSidebarContext(context);
    const host = await vi.waitFor(() => {
      const element = document.querySelector<HTMLElement>("openclaw-app-sidebar");
      expect(element?.isConnected).toBe(true);
      return element!;
    });
    expect(getAppSidebarOwner(host)).toBeUndefined();
    expect(host.querySelector("aside.sidebar")).toBeNull();

    context.connectionBootstrap.releaseSidebar();
    const { sidebar } = await mounted;
    expect(sidebar.hostElement).toBe(host);
    expect(getAppSidebarOwner(host)).toBeDefined();
    await vi.waitFor(() => expect(host.querySelector("aside.sidebar")).not.toBeNull());
  });
});
