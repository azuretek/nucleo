import { afterEach, describe, expect, it, vi } from "vitest";
import { createConnectionBootstrapCoordinator } from "./connection-bootstrap.ts";
import { createForegroundRequestGate } from "./foreground-request-gate.ts";

function manualTimer() {
  const pending: (() => void)[] = [];
  return {
    setTimer: (callback: () => void) => {
      pending.push(callback);
    },
    fire: () => pending.splice(0).forEach((callback) => callback()),
    count: () => pending.length,
  };
}

describe("foreground request gate", () => {
  it("lets the transcript calls leave and holds off-screen calls until release", async () => {
    const timer = manualTimer();
    const gate = createForegroundRequestGate({ armed: true, setTimer: timer.setTimer });
    expect(gate.hold("sessions.messages.subscribe")).toBeUndefined();
    expect(gate.hold("chat.startup")).toBeUndefined();
    expect(gate.hold("sessions.resolve")).toBeUndefined();
    const order: string[] = [];
    const config = gate.hold("config.get");
    const roster = gate.hold("sessions.subscribe");
    expect(config).toBeInstanceOf(Promise);
    expect(roster).toBe(config);
    void config?.then(() => order.push("config.get"));
    await Promise.resolve();
    expect(order).toEqual([]);
    gate.release();
    await config;
    expect(order).toEqual(["config.get"]);
    expect(gate.hold("users.self")).toBeUndefined();
  });

  it("bounds the hold when the transcript never becomes ready", async () => {
    const timer = manualTimer();
    const gate = createForegroundRequestGate({ armed: true, setTimer: timer.setTimer });
    const held = gate.hold("agents.list");
    expect(timer.count()).toBe(1);
    void gate.hold("config.get");
    expect(timer.count()).toBe(1);
    timer.fire();
    await expect(held).resolves.toBeUndefined();
    expect(gate.released).toBe(true);
  });

  it("holds nothing when the first route is not a chat", () => {
    const gate = createForegroundRequestGate({ armed: false });
    expect(gate.hold("config.get")).toBeUndefined();
  });
});

describe("connection bootstrap foreground settlement", () => {
  it("reports settlement only once the connected foreground pane is ready", () => {
    const coordinator = createConnectionBootstrapCoordinator();
    const client = {};
    const owner = {};
    let settled = 0;
    coordinator.setForegroundRoute(undefined);
    coordinator.onForegroundSettled(() => {
      settled += 1;
    });
    coordinator.synchronize({ client, connected: true });
    expect(settled).toBe(0);
    coordinator.setForegroundRoute("agent:main:chat");
    coordinator.setForegroundPane(owner, { sessionKey: "agent:main:chat", client, ready: false });
    expect(settled).toBe(0);
    coordinator.setForegroundPane(owner, { sessionKey: "agent:main:chat", client, ready: true });
    expect(settled).toBeGreaterThan(0);
  });

  it("reports settlement at once when the route is not a chat", () => {
    const coordinator = createConnectionBootstrapCoordinator();
    let settled = 0;
    coordinator.setForegroundRoute(null);
    coordinator.onForegroundSettled(() => {
      settled += 1;
    });
    expect(settled).toBe(0);
    coordinator.synchronize({ client: {}, connected: true });
    expect(settled).toBeGreaterThan(0);
  });

  describe("whenForegroundSettled", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("waits for the foreground pane, then resolves", async () => {
      const coordinator = createConnectionBootstrapCoordinator();
      const client = {};
      const owner = {};
      coordinator.setForegroundRoute("agent:main:chat");
      coordinator.synchronize({ client, connected: true });
      let settled = false;
      const pending = coordinator.whenForegroundSettled(60_000).then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      coordinator.setForegroundPane(owner, { sessionKey: "agent:main:chat", client, ready: true });
      await pending;
      expect(settled).toBe(true);
    });

    it("gives up after its bound", async () => {
      vi.useFakeTimers();
      const coordinator = createConnectionBootstrapCoordinator();
      coordinator.setForegroundRoute("agent:main:chat");
      coordinator.synchronize({ client: {}, connected: true });
      let settled = false;
      const pending = coordinator.whenForegroundSettled(4_000).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(3_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(settled).toBe(true);
    });
  });
});
