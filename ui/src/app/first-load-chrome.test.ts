import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  CHROME_IDLE_GRACE_MS,
  createConnectionBootstrapCoordinator,
} from "./connection-bootstrap.ts";
import { holdChromeForOpenedChat } from "./first-load-chrome.ts";
import type { ApplicationGatewaySnapshot } from "./gateway.ts";

function gatewayStub() {
  const listeners = new Set<(snapshot: ApplicationGatewaySnapshot) => void>();
  const snapshot = { phase: "stopped" } as ApplicationGatewaySnapshot;
  return {
    listeners,
    snapshot,
    subscribe(listener: (snapshot: ApplicationGatewaySnapshot) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(phase: ApplicationGatewaySnapshot["phase"]) {
      snapshot.phase = phase;
      for (const listener of listeners) {
        listener({ phase } as ApplicationGatewaySnapshot);
      }
    },
  };
}

function routerStub(routeId = "chat") {
  const listeners = new Set<() => void>();
  const state: { matches: { routeId: string }[]; pendingMatches: unknown[] } = {
    matches: [{ routeId }],
    pendingMatches: [],
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getState: () => state as never,
    navigate(next: string) {
      state.matches = [{ routeId: next }];
      for (const listener of listeners) {
        listener();
      }
    },
    loading(pending: boolean) {
      state.pendingMatches = pending ? [{}] : [];
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("does not hold the sidebar outside a chat route", () => {
  const coordinator = createConnectionBootstrapCoordinator();
  holdChromeForOpenedChat(coordinator, gatewayStub(), routerStub(), "agents");
  expect(coordinator.chromeHeld).toBe(false);
});

it("holds the sidebar while the Gateway is on its way, and releases it when the Gateway cannot deliver", () => {
  const coordinator = createConnectionBootstrapCoordinator();
  const gateway = gatewayStub();
  holdChromeForOpenedChat(coordinator, gateway, routerStub(), "chat");
  // Each brief: together they stay within the network-wait grace.
  for (const phase of ["stopped", "connecting", "starting", "connected"] as const) {
    gateway.emit(phase);
    vi.advanceTimersByTime(20);
    expect(coordinator.chromeHeld, phase).toBe(true);
  }
  gateway.emit("offline");
  expect(coordinator.chromeHeld).toBe(false);
  expect(gateway.listeners.size).toBe(0);
});

it("releases the sidebar when the Gateway stops after it had started connecting", () => {
  const coordinator = createConnectionBootstrapCoordinator();
  const gateway = gatewayStub();
  holdChromeForOpenedChat(coordinator, gateway, routerStub(), "chat");
  gateway.emit("connecting");
  gateway.emit("stopped");
  expect(coordinator.chromeHeld).toBe(false);
});

it("never withholds the sidebar for longer than its bound", () => {
  const coordinator = createConnectionBootstrapCoordinator();
  const gateway = gatewayStub();
  const client = {};
  holdChromeForOpenedChat(coordinator, gateway, routerStub(), "chat");
  // The transcript data is in hand, so only drawing it, which never finishes here, holds.
  coordinator.synchronize({ client, connected: true });
  coordinator.setForegroundRoute("agent:main:opened");
  coordinator.setForegroundPane({}, { sessionKey: "agent:main:opened", client, ready: true });
  vi.advanceTimersByTime(14_999);
  expect(coordinator.chromeHeld).toBe(true);
  vi.advanceTimersByTime(1);
  expect(coordinator.chromeHeld).toBe(false);
  expect(gateway.listeners.size).toBe(0);
});

it("releases the chrome when the first load leaves the opened chat for another page", () => {
  const coordinator = createConnectionBootstrapCoordinator();
  const router = routerStub();
  holdChromeForOpenedChat(coordinator, gatewayStub(), router, "chat");
  router.navigate("chat");
  expect(coordinator.chromeHeld).toBe(true);
  router.navigate("agents");
  expect(coordinator.chromeHeld).toBe(false);
});

it("keeps the chrome held through routes presented before the opened chat", () => {
  const coordinator = createConnectionBootstrapCoordinator();
  const router = routerStub("login");
  holdChromeForOpenedChat(coordinator, gatewayStub(), router, "chat");
  router.navigate("login");
  expect(coordinator.chromeHeld).toBe(true);
  router.navigate("chat");
  expect(coordinator.chromeHeld).toBe(true);
});

it("releases the chrome once the main thread has been idle for the grace with nothing in hand", () => {
  const coordinator = createConnectionBootstrapCoordinator();
  holdChromeForOpenedChat(coordinator, gatewayStub(), routerStub(), "chat");
  vi.advanceTimersByTime(CHROME_IDLE_GRACE_MS - 16);
  expect(coordinator.chromeHeld).toBe(true);
  vi.advanceTimersByTime(32);
  expect(coordinator.chromeHeld).toBe(false);
});

/** Advance one timer slice while the main thread is busy: the slice fires late. */
function busySlice(ms: number) {
  vi.setSystemTime(Date.now() + ms);
  vi.advanceTimersByTime(16);
}

it("does not count a busy main thread as idle", () => {
  const coordinator = createConnectionBootstrapCoordinator();
  holdChromeForOpenedChat(coordinator, gatewayStub(), routerStub(), "chat");
  for (let slice = 0; slice < 60; slice += 1) {
    busySlice(40);
  }
  expect(coordinator.chromeHeld).toBe(true);
});

it("releases within a bounded time on a throttled thread that still has idle gaps", () => {
  const coordinator = createConnectionBootstrapCoordinator();
  holdChromeForOpenedChat(coordinator, gatewayStub(), routerStub(), "chat");
  const started = Date.now();
  // Like a 4x-throttled boot: three busy slices for every idle one.
  for (let slice = 0; slice < 200 && coordinator.chromeHeld; slice += 1) {
    if (slice % 4 === 3) {
      vi.advanceTimersByTime(16);
    } else {
      busySlice(40);
    }
  }
  expect(coordinator.chromeHeld).toBe(false);
  expect(Date.now() - started).toBeLessThan(2_000);
});

it("stops counting idle time once the transcript data is in hand", () => {
  const coordinator = createConnectionBootstrapCoordinator();
  const client = {};
  holdChromeForOpenedChat(coordinator, gatewayStub(), routerStub(), "chat");
  coordinator.synchronize({ client, connected: true });
  coordinator.setForegroundRoute("agent:main:opened");
  coordinator.setForegroundPane({}, { sessionKey: "agent:main:opened", client, ready: true });
  vi.advanceTimersByTime(CHROME_IDLE_GRACE_MS * 10);
  expect(coordinator.chromeHeld).toBe(true);
});
