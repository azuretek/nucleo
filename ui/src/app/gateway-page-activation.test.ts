/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { startGatewayPageActivation } from "./gateway-page-activation.ts";
import { refreshControlUiServiceWorker } from "./sw-refresh.runtime.ts";

vi.mock("./sw-refresh.runtime.ts", () => ({
  refreshControlUiServiceWorker: vi.fn(async () => false),
}));

afterEach(() => {
  vi.mocked(refreshControlUiServiceWorker).mockClear();
  vi.restoreAllMocks();
});

describe("Gateway page activation", () => {
  it("does not replace an in-flight recovery for staggered foreground signals", async () => {
    const client = { needsWakeReconnect: true };
    const gateway: {
      snapshot: { phase: "connected" | "connecting"; client: typeof client };
      connect: Mock<() => void>;
    } = { snapshot: { phase: "connected", client }, connect: vi.fn<() => void>() };
    gateway.connect.mockImplementation(() => {
      gateway.snapshot.phase = "connecting";
    });
    const dispose = startGatewayPageActivation(gateway, document, window);
    try {
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
      await Promise.resolve();
      expect(gateway.connect).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(refreshControlUiServiceWorker).toHaveBeenCalled());
    } finally {
      dispose();
    }
  });

  it("replaces a recovery still connecting after the page was hidden again", async () => {
    const first = { needsWakeReconnect: true };
    const second = { needsWakeReconnect: true };
    const gateway: {
      snapshot: { phase: "connected" | "connecting"; client: typeof first };
      connect: Mock<() => void>;
    } = { snapshot: { phase: "connected", client: first }, connect: vi.fn<() => void>() };
    gateway.connect.mockImplementation(() => {
      gateway.snapshot = { phase: "connecting", client: second };
    });
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    const dispose = startGatewayPageActivation(gateway, document, window);
    try {
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
      expect(gateway.connect).toHaveBeenCalledTimes(1);
      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
      expect(gateway.connect).toHaveBeenCalledTimes(2);
      // Let both activations' service worker refreshes land before the next test counts them.
      await vi.waitFor(() => expect(refreshControlUiServiceWorker).toHaveBeenCalled());
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 50);
      });
    } finally {
      dispose();
      Reflect.deleteProperty(document, "visibilityState");
    }
  });

  it.each(["connecting", "starting", "connected", "reconnecting"] as const)(
    "recovers stale retryable %s state without page navigation",
    async (phase) => {
      const connect = vi.fn();
      const dispose = startGatewayPageActivation(
        { snapshot: { phase, client: { needsWakeReconnect: true } }, connect },
        document,
        window,
      );
      try {
        window.dispatchEvent(new Event("online"));
        await vi.waitFor(() => expect(refreshControlUiServiceWorker).toHaveBeenCalledOnce());
        expect(connect).toHaveBeenCalledOnce();
      } finally {
        dispose();
      }
    },
  );

  it("keeps persisted pageshow recovery even for an apparently healthy socket", async () => {
    const connect = vi.fn();
    const dispose = startGatewayPageActivation(
      { snapshot: { phase: "connected", client: { needsWakeReconnect: false } }, connect },
      document,
      window,
    );
    try {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
      await vi.waitFor(() => expect(refreshControlUiServiceWorker).toHaveBeenCalledOnce());
      expect(connect).toHaveBeenCalledOnce();
    } finally {
      dispose();
    }
  });

  it.each(["stopped", "offline", "reload-required"] as const)(
    "does not restart a terminal %s connection on activation",
    async (phase) => {
      const connect = vi.fn();
      const visibility = vi.spyOn(document, "visibilityState", "get");
      visibility.mockReturnValue("hidden");
      const dispose = startGatewayPageActivation(
        { snapshot: { phase, client: { needsWakeReconnect: true } }, connect },
        document,
        window,
      );
      try {
        visibility.mockReturnValue("visible");
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("online"));
        window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
        await Promise.resolve();
        await vi.waitFor(() => expect(refreshControlUiServiceWorker).toHaveBeenCalledOnce());
        expect(connect).not.toHaveBeenCalled();
      } finally {
        dispose();
      }
    },
  );

  it("coalesces foreground signals into one stale-client recovery", async () => {
    const connect = vi.fn();
    const visibility = vi.spyOn(document, "visibilityState", "get");
    visibility.mockReturnValue("hidden");
    const dispose = startGatewayPageActivation(
      { snapshot: { phase: "connected", client: { needsWakeReconnect: true } }, connect },
      document,
      window,
    );

    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    await Promise.resolve();

    expect(connect).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(refreshControlUiServiceWorker).toHaveBeenCalledOnce());
    dispose();
  });

  it("keeps a healthy client mounted when the browser reports online", async () => {
    const connect = vi.fn();
    const dispose = startGatewayPageActivation(
      { snapshot: { phase: "connected", client: { needsWakeReconnect: false } }, connect },
      document,
      window,
    );

    window.dispatchEvent(new Event("online"));
    await Promise.resolve();

    expect(connect).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(refreshControlUiServiceWorker).toHaveBeenCalledOnce());
    dispose();
  });

  it("ignores initial pageshow and removes every listener on dispose", async () => {
    const connect = vi.fn();
    const dispose = startGatewayPageActivation(
      { snapshot: { phase: "connected", client: { needsWakeReconnect: true } }, connect },
      document,
      window,
    );

    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
    await Promise.resolve();
    expect(connect).not.toHaveBeenCalled();

    dispose();
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    window.dispatchEvent(new Event("online"));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(connect).not.toHaveBeenCalled();
    expect(refreshControlUiServiceWorker).not.toHaveBeenCalled();
  });
});
