import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.ts";
import { createConnectionBootstrapCoordinator } from "../app/connection-bootstrap.ts";
import type { ApplicationContext } from "../app/context.ts";
import { scheduleSidebarSessionLineage } from "./app-sidebar-child-session-data.ts";

describe("sidebar lineage bootstrap admission", () => {
  it("admits new navigation without waiting for retired lineage transport", async () => {
    const client = {};
    const connectionBootstrap = createConnectionBootstrapCoordinator();
    connectionBootstrap.synchronize({ client, connected: true });
    connectionBootstrap.setForegroundRoute("first");
    const pending = createDeferred();
    const load = vi.fn((_key: string) => pending.promise);
    let route = "first";
    const context = {
      gateway: { snapshot: { client } },
      connectionBootstrap,
    } as unknown as ApplicationContext;
    const owner = {
      readContext: () => context,
      isConnected: () => true,
      sessionData: { loadActiveSessionLineage: load },
      getRouteSessionKey: () => route,
    };
    scheduleSidebarSessionLineage(owner);
    expect(load).not.toHaveBeenCalled();
    connectionBootstrap.setForegroundRoute(null);
    await Promise.resolve();
    expect(load).toHaveBeenCalledWith("first");
    route = "second";
    scheduleSidebarSessionLineage(owner);
    await Promise.resolve();
    expect(load.mock.calls.map(([key]) => key)).toEqual(["first", "second"]);
    pending.resolve();
  });
});
