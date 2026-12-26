import { describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGatewaySnapshot } from "../../app/context.ts";
import { NotificationDeliveryState } from "./notification-delivery-state.ts";

// The preference key the Gateway reads (NOTIFICATION_DELIVERY_PREFERENCES_KEY).
const DELIVERY_KEY = "notifications.delivery.v1";

function harness(stored?: unknown) {
  let current = stored;
  const saved: unknown[] = [];
  const request = vi.fn(async (method: string, body: Record<string, unknown>) => {
    if (method === "users.prefs.get") {
      return { status: "ok", entries: current ? { [DELIVERY_KEY]: current } : {} };
    }
    const entries = body.entries as Record<string, unknown>;
    saved.push(entries[DELIVERY_KEY]);
    current = entries[DELIVERY_KEY];
    return { status: "ok" };
  });
  const onActionError = vi.fn();
  const state = new NotificationDeliveryState(() => {}, onActionError);
  state.sync({
    phase: "connected",
    client: { request } as unknown as GatewayBrowserClient,
    selfUser: { id: "alice" },
    hello: {
      server: { connId: "c1" },
      auth: { role: "operator", scopes: ["operator.read", "operator.write"] },
    },
  } as unknown as ApplicationGatewaySnapshot);
  return { state, request, saved, onActionError };
}

describe("where notifications go", () => {
  it("reads every device and phones-only clearing when nothing is saved, as before", async () => {
    const { state } = harness();
    await vi.waitFor(() => expect(state.loading).toBe(false));
    expect(state.visible).toBe(true);
    expect(state.settings).toEqual({ sendTo: "every-device", clearWhenViewed: "phones" });
  });

  it("saves each change under the key the Gateway reads, keeping the other setting", async () => {
    const { state, saved, onActionError } = harness({ clearWhenViewed: "every-device" });
    await vi.waitFor(() => expect(state.loading).toBe(false));
    await state.update({ sendTo: "device-in-use" });
    expect(saved).toEqual([{ sendTo: "device-in-use", clearWhenViewed: "every-device" }]);
    expect(state.settings).toEqual({ sendTo: "device-in-use", clearWhenViewed: "every-device" });
    expect(onActionError).not.toHaveBeenCalled();
  });

  it("reads back what it saved after a reconnect", async () => {
    const first = harness();
    await vi.waitFor(() => expect(first.state.loading).toBe(false));
    await first.state.update({ sendTo: "device-in-use", clearWhenViewed: "every-device" });
    const second = harness(first.saved.at(-1));
    await vi.waitFor(() => expect(second.state.loading).toBe(false));
    expect(second.state.settings).toEqual({
      sendTo: "device-in-use",
      clearWhenViewed: "every-device",
    });
  });
});
