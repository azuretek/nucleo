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
  const client = { connectionGeneration: 0, whenRequestsSettled: vi.fn(() => settled.promise) };
  let snapshot: { phase: string; client: typeof client | null; hello?: object } = {
    phase: "connecting",
    client: null,
  };
  const listeners = new Set<(next: typeof snapshot) => void>();
  const publish = (next: typeof snapshot) => {
    snapshot = next;
    for (const listener of listeners) {
      listener(snapshot);
    }
  };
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
    replaceHello: () => publish({ ...snapshot, hello: {} }),
    disconnect: () => publish({ phase: "reconnecting", client }),
    connect: () => publish({ phase: "connected", client }),
  };
}

const presented = () => Promise.resolve(true);

describe("first screen background hold", () => {
  it("holds background work until the committed screen's reads answer, it commits and paints", async () => {
    const coordinator = createConnectionBootstrapCoordinator();
    const router = createRouterFixture({
      status: "loading",
      matches: [],
      pendingMatches: [{ routeId: "usage" }],
    });
    const gateway = createGatewayFixture();
    const presentation = createDeferred<boolean>();
    const paints: Array<() => void> = [];
    const stop = holdBackgroundUntilFirstScreen({
      coordinator,
      gateway,
      router,
      afterPaint: (callback) => paints.push(callback),
      settlePresentation: () => presentation.promise,
      isDrawn: () => true,
    });
    expect(coordinator.foregroundScreen).toBe("usage");
    coordinator.synchronize({ client: gateway.client, connected: true });
    const roster = vi.fn(async () => {});
    const foreground = vi.fn(async () => {});
    const background = coordinator.run("roster", roster, { background: true });
    await coordinator.run("route data", foreground);
    expect(foreground).toHaveBeenCalledOnce();
    expect(coordinator.foregroundReady).toBe(false);

    gateway.connect();
    router.set({ status: "success", matches: [{ routeId: "usage" }], pendingMatches: [] });
    expect(gateway.client.whenRequestsSettled).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(paints).toHaveLength(0);

    gateway.settled.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(paints).toHaveLength(0);
    presentation.resolve(true);
    await vi.waitFor(() => expect(paints).toHaveLength(1));
    expect(roster).not.toHaveBeenCalled();
    paints[0]?.();
    await background;
    expect(roster).toHaveBeenCalledOnce();
    expect(coordinator.foregroundScreen).toBeNull();
    expect(coordinator.foregroundReady).toBe(true);
    stop();
  });

  it("hands a chat route that names its session to the transcript pane priority", async () => {
    const coordinator = createConnectionBootstrapCoordinator();
    const selected = "agent:main:selected";
    const router = createRouterFixture({
      status: "loading",
      matches: [],
      pendingMatches: [{ routeId: "chat", data: { kind: "session", sessionKey: selected } }],
    });
    const gateway = createGatewayFixture();
    const handoff = vi.fn(() => coordinator.setForegroundRoute(selected));
    holdBackgroundUntilFirstScreen({
      coordinator,
      gateway,
      router,
      beforeChatHandoff: handoff,
      afterPaint: () => {},
      settlePresentation: presented,
    });
    coordinator.synchronize({ client: gateway.client, connected: true });
    const roster = vi.fn(async () => {});
    const background = coordinator.run("roster", roster, { background: true });

    expect(handoff).toHaveBeenCalledOnce();
    expect(coordinator.foregroundScreen).toBeNull();
    expect(gateway.client.whenRequestsSettled).not.toHaveBeenCalled();
    expect(roster).not.toHaveBeenCalled();
    coordinator.setForegroundPane(
      {},
      { sessionKey: selected, client: gateway.client, ready: true },
    );
    await background;
    expect(roster).toHaveBeenCalledOnce();
  });

  it("releases the shell's background reads to a route drawn from them, holding later work until it draws", async () => {
    const coordinator = createConnectionBootstrapCoordinator();
    const router = createRouterFixture({
      status: "loading",
      matches: [],
      pendingMatches: [{ routeId: "dashboards" }],
    });
    const gateway = createGatewayFixture();
    const paints: Array<() => void> = [];
    const stop = holdBackgroundUntilFirstScreen({
      coordinator,
      gateway,
      router,
      afterPaint: (callback) => paints.push(callback),
      settlePresentation: presented,
      isDrawn: () => true,
    });
    coordinator.synchronize({ client: gateway.client, connected: true });
    const roster = vi.fn(async () => {});
    const questions = vi.fn(async () => {});
    await coordinator.run("roster", roster, { background: true });
    const afterFirstScreen = coordinator.run("questions", questions, { afterFirstScreen: true });
    expect(roster).toHaveBeenCalledOnce();
    expect(coordinator.foregroundScreen).toBeNull();
    expect(questions).not.toHaveBeenCalled();

    gateway.connect();
    router.set({ status: "success", matches: [{ routeId: "dashboards" }], pendingMatches: [] });
    gateway.settled.resolve();
    await vi.waitFor(() => expect(paints).toHaveLength(1));
    expect(questions).not.toHaveBeenCalled();
    paints[0]?.();
    await afterFirstScreen;
    expect(questions).toHaveBeenCalledOnce();
    expect(coordinator.firstScreenDrawn).toBe(true);
    stop();
  });

  it("holds a bare chat route that is still resolving its session", () => {
    const coordinator = createConnectionBootstrapCoordinator();
    const router = createRouterFixture({
      status: "loading",
      matches: [],
      pendingMatches: [{ routeId: "chat" }],
    });
    const gateway = createGatewayFixture();
    const stop = holdBackgroundUntilFirstScreen({
      coordinator,
      gateway,
      router,
      afterPaint: () => {},
      settlePresentation: presented,
    });
    expect(coordinator.foregroundScreen).toBe("chat");
    expect(coordinator.firstScreenDrawn).toBe(false);
    stop();
    expect(coordinator.foregroundScreen).toBeNull();
    expect(coordinator.firstScreenDrawn).toBe(true);
  });

  it.each(["reconnect", "navigation", "generation", "hello"] as const)(
    "retires a pending first-screen settlement after %s",
    async (change) => {
      const coordinator = createConnectionBootstrapCoordinator();
      const router = createRouterFixture({
        status: "success",
        matches: [{ routeId: "usage" }],
        pendingMatches: [],
      });
      const gateway = createGatewayFixture();
      const replacement = createDeferred();
      gateway.client.whenRequestsSettled
        .mockReturnValueOnce(gateway.settled.promise)
        .mockReturnValueOnce(replacement.promise);
      const paints: Array<() => void> = [];
      const stop = holdBackgroundUntilFirstScreen({
        coordinator,
        gateway,
        router,
        afterPaint: (callback) => paints.push(callback),
        settlePresentation: presented,
        isDrawn: () => true,
      });
      coordinator.synchronize({ client: gateway.client, connected: true });
      const roster = vi.fn(async () => {});
      const background = coordinator.run("roster", roster, { background: true });
      gateway.connect();
      if (change === "reconnect") {
        gateway.disconnect();
        gateway.connect();
      } else if (change === "navigation") {
        router.set({
          status: "loading",
          matches: router.getState().matches,
          pendingMatches: [{ routeId: "logs" }],
        });
        expect(coordinator.foregroundScreen).toBe("logs");
        router.set({ status: "success", matches: [{ routeId: "logs" }], pendingMatches: [] });
      } else if (change === "hello") {
        gateway.replaceHello();
      } else {
        gateway.client.connectionGeneration += 1;
        gateway.connect();
      }
      expect(gateway.client.whenRequestsSettled).toHaveBeenCalledTimes(2);
      gateway.settled.resolve();
      for (let tick = 0; tick < 4; tick += 1) {
        await Promise.resolve();
      }
      expect(paints).toHaveLength(0);
      expect(roster).not.toHaveBeenCalled();
      replacement.resolve();
      await vi.waitFor(() => expect(paints).toHaveLength(1));
      paints[0]?.();
      await background;
      expect(roster).toHaveBeenCalledOnce();
      stop();
    },
  );

  it("does not let an old queued paint release a reconnected first screen", async () => {
    const coordinator = createConnectionBootstrapCoordinator();
    const router = createRouterFixture({
      status: "success",
      matches: [{ routeId: "usage" }],
      pendingMatches: [],
    });
    const gateway = createGatewayFixture();
    const replacement = createDeferred();
    gateway.client.whenRequestsSettled
      .mockReturnValueOnce(gateway.settled.promise)
      .mockReturnValueOnce(replacement.promise);
    const paints: Array<() => void> = [];
    const stop = holdBackgroundUntilFirstScreen({
      coordinator,
      gateway,
      router,
      afterPaint: (callback) => paints.push(callback),
      settlePresentation: presented,
      isDrawn: () => true,
    });
    coordinator.synchronize({ client: gateway.client, connected: true });
    const roster = vi.fn(async () => {});
    const background = coordinator.run("roster", roster, { background: true });
    gateway.connect();
    gateway.settled.resolve();
    await vi.waitFor(() => expect(paints).toHaveLength(1));
    gateway.disconnect();
    gateway.connect();
    paints[0]?.();
    await Promise.resolve();
    expect(roster).not.toHaveBeenCalled();
    replacement.resolve();
    await vi.waitFor(() => expect(paints).toHaveLength(2));
    paints[1]?.();
    await background;
    expect(roster).toHaveBeenCalledOnce();
    stop();
  });

  it("waits for the loading placeholder to clear and retires a stale drawing observer", async () => {
    const observers: Array<{ notify: () => void; disconnect: ReturnType<typeof vi.fn> }> = [];
    vi.stubGlobal(
      "MutationObserver",
      class {
        disconnect = vi.fn();
        constructor(notify: () => void) {
          observers.push({ notify, disconnect: this.disconnect });
        }
        observe() {}
      },
    );
    vi.stubGlobal("document", {});
    let stop = () => {};
    try {
      const coordinator = createConnectionBootstrapCoordinator();
      const router = createRouterFixture({
        status: "success",
        matches: [{ routeId: "usage" }],
        pendingMatches: [],
      });
      const gateway = createGatewayFixture();
      const replacement = createDeferred();
      gateway.client.whenRequestsSettled
        .mockReturnValueOnce(gateway.settled.promise)
        .mockReturnValueOnce(replacement.promise);
      const paints: Array<() => void> = [];
      let drawn = false;
      stop = holdBackgroundUntilFirstScreen({
        coordinator,
        gateway,
        router,
        afterPaint: (callback) => paints.push(callback),
        settlePresentation: presented,
        isDrawn: () => drawn,
      });
      coordinator.synchronize({ client: gateway.client, connected: true });
      const roster = vi.fn(async () => {});
      const background = coordinator.run("roster", roster, { background: true });
      gateway.connect();
      gateway.settled.resolve();
      await vi.waitFor(() => expect(paints).toHaveLength(1));
      paints[0]?.();
      expect(observers).toHaveLength(1);
      gateway.disconnect();
      gateway.connect();
      expect(observers[0]?.disconnect).toHaveBeenCalledOnce();
      drawn = true;
      observers[0]?.notify();
      expect(roster).not.toHaveBeenCalled();
      replacement.resolve();
      await vi.waitFor(() => expect(paints).toHaveLength(2));
      paints[1]?.();
      await background;
      expect(roster).toHaveBeenCalledOnce();
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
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
        settlePresentation: presented,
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
