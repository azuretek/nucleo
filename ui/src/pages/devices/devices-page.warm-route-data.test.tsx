/* @vitest-environment jsdom */

import type { SystemInfoResult } from "@openclaw/gateway-protocol";
import { flush } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import {
  clientFor,
  gatewayFixture,
  gatewaySnapshot,
  mountPage,
  responseFor,
  setupDevicesPageFixtures,
} from "./devices-page.test-support.tsx";

describe("DevicesPage route data captured before the connection", () => {
  setupDevicesPageFixtures();

  // A warm boot runs the route loader while the Gateway is still connecting. Its data reaches
  // the page after the page has bound to the connected client and started its own host read.
  it("keeps the host read it already started on this connection", async () => {
    const systemInfo = createDeferred<SystemInfoResult>();
    const { client, request } = clientFor(
      vi.fn(async (method: string) =>
        method === "system.info" ? systemInfo.promise : responseFor(method),
      ),
    );
    const connected = gatewaySnapshot(client, true, ["system.info"], ["operator.admin"]);
    const connecting = { ...connected, phase: "connecting" as const, hello: null };
    mountPage(gatewayFixture(connected), {}, { gatewaySnapshot: connecting });
    await Promise.resolve();
    flush();
    systemInfo.resolve({} as SystemInfoResult);
    await vi.waitFor(() =>
      expect(request.mock.calls.some(([method]) => method === "node.list")).toBe(true),
    );
    await Promise.resolve();
    flush();
    expect(request.mock.calls.filter(([method]) => method === "system.info")).toHaveLength(1);
  });
});
