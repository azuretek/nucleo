import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createConnectionBootstrapCoordinator } from "./connection-bootstrap.ts";
import { holdBackgroundUntilFirstScreen } from "./first-screen-bootstrap.ts";

type RouterFixtureState = {
  status: "idle" | "loading" | "success" | "error" | "notFound" | "redirected";
  matches: { routeId: string; data?: unknown }[];
  pendingMatches: { routeId: string; data?: unknown }[];
};

function createRouterFixture(initial: RouterFixtureState) {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next: RouterFixtureState) {
      state = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

function createGatewayFixture() {
  const settled = createDeferred();
  const client = { whenRequestsSettled: vi.fn(() => settled.promise) };
  let snapshot: { phase: string; client: typeof client | null } = {
    phase: "connecting",
    client: null,
  };
  const listeners = new Set<(next: typeof snapshot) => void>();
  return {
    client,
    settled,
    get snapshot() {
      return snapshot;
    },
    subscribe: (listener: (next: typeof snapshot) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    connect() {
      snapshot = { phase: "connected", client };
      for (const listener of listeners) {
        listener(snapshot);
      }
    },
  };
}

describe("first screen background gate", () => {
  it("holds background bootstrap work until the committed screen's reads answer and it paints", async () => {
    const coordinator = createConnectionBootstrapCoordinator();
    const router = createRouterFixture({
      status: "loading",
      matches: [],
      pendingMatches: [{ routeId: "usage" }],
    });
    const gateway = createGatewayFixture();
    const paints: Array<() => void> = [];
    const stop = holdBackgroundUntilFirstScreen({
      coordinator,
      gateway,
      router,
      afterPaint: (callback) => paints.push(callback),
      isDrawn: () => true,
    });
    coordinator.synchronize({ client: gateway.client, connected: true });
    const roster = vi.fn(async () => {});
    const foreground = vi.fn(async () => {});
    const background = coordinator.run("roster", roster, { background: true });
    await coordinator.run("route data", foreground);
    expect(foreground).toHaveBeenCalledOnce();

    gateway.connect();
    router.set({ status: "success", matches: [{ routeId: "usage" }], pendingMatches: [] });
    expect(gateway.client.whenRequestsSettled).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(paints).toHaveLength(0);
    expect(roster).not.toHaveBeenCalled();

    gateway.settled.resolve();
    await vi.waitFor(() => expect(paints).toHaveLength(1));
    expect(roster).not.toHaveBeenCalled();
    paints[0]?.();
    await background;
    expect(roster).toHaveBeenCalledOnce();
    stop();
  });

  it("leaves a chat route that names its session to the transcript gate", async () => {
    const coordinator = createConnectionBootstrapCoordinator();
    const router = createRouterFixture({
      status: "loading",
      matches: [],
      pendingMatches: [
        { routeId: "chat", data: { kind: "session", sessionKey: "agent:main:selected" } },
      ],
    });
    const gateway = createGatewayFixture();
    holdBackgroundUntilFirstScreen({ coordinator, gateway, router, afterPaint: () => {} });
    coordinator.synchronize({ client: gateway.client, connected: true });
    const roster = vi.fn(async () => {});

    await coordinator.run("roster", roster, { background: true });

    expect(roster).toHaveBeenCalledOnce();
    expect(gateway.client.whenRequestsSettled).not.toHaveBeenCalled();
  });

  it("releases background work at its deadline when the first screen never settles", async () => {
    vi.useFakeTimers();
    try {
      const coordinator = createConnectionBootstrapCoordinator();
      const router = createRouterFixture({
        status: "loading",
        matches: [],
        pendingMatches: [{ routeId: "logs" }],
      });
      const gateway = createGatewayFixture();
      holdBackgroundUntilFirstScreen({
        coordinator,
        gateway,
        router,
        afterPaint: () => {},
        deadlineMs: 1_000,
      });
      coordinator.synchronize({ client: gateway.client, connected: true });
      const roster = vi.fn(async () => {});
      const background = coordinator.run("roster", roster, { background: true });

      await vi.advanceTimersByTimeAsync(999);
      expect(roster).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await background;
      expect(roster).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
