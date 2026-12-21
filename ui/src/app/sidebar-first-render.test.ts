import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createConnectionBootstrapCoordinator } from "./connection-bootstrap.ts";
import type { ApplicationGatewaySnapshot } from "./gateway.ts";
import { holdSidebarForOpenedChat } from "./sidebar-first-render.ts";

function gatewayStub() {
  const listeners = new Set<(snapshot: ApplicationGatewaySnapshot) => void>();
  return {
    listeners,
    subscribe(listener: (snapshot: ApplicationGatewaySnapshot) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(phase: ApplicationGatewaySnapshot["phase"]) {
      for (const listener of listeners) {
        listener({ phase } as ApplicationGatewaySnapshot);
      }
    },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("does not hold the sidebar outside a chat route", () => {
  const coordinator = createConnectionBootstrapCoordinator();
  holdSidebarForOpenedChat(coordinator, gatewayStub(), "agents");
  expect(coordinator.sidebarHeld).toBe(false);
});

it("holds the sidebar while the Gateway is on its way, and releases it when the Gateway cannot deliver", () => {
  const coordinator = createConnectionBootstrapCoordinator();
  const gateway = gatewayStub();
  holdSidebarForOpenedChat(coordinator, gateway, "chat");
  for (const phase of ["stopped", "connecting", "starting", "connected"] as const) {
    gateway.emit(phase);
    expect(coordinator.sidebarHeld, phase).toBe(true);
  }
  gateway.emit("offline");
  expect(coordinator.sidebarHeld).toBe(false);
  expect(gateway.listeners.size).toBe(0);
});

it("releases the sidebar when the Gateway stops after it had started connecting", () => {
  const coordinator = createConnectionBootstrapCoordinator();
  const gateway = gatewayStub();
  holdSidebarForOpenedChat(coordinator, gateway, "chat");
  gateway.emit("connecting");
  gateway.emit("stopped");
  expect(coordinator.sidebarHeld).toBe(false);
});

it("never withholds the sidebar for longer than its bound", () => {
  const coordinator = createConnectionBootstrapCoordinator();
  const gateway = gatewayStub();
  holdSidebarForOpenedChat(coordinator, gateway, "chat");
  vi.advanceTimersByTime(14_999);
  expect(coordinator.sidebarHeld).toBe(true);
  vi.advanceTimersByTime(1);
  expect(coordinator.sidebarHeld).toBe(false);
  expect(gateway.listeners.size).toBe(0);
});
