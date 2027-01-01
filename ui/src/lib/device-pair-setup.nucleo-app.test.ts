// @vitest-environment node
/**
 * Núcleo: the Devices page's Núcleo app option mints the bounded Control UI pairing
 * code (device.pair.setupCode with bootstrapProfile "control-ui"), keeps that access
 * through the setup's lifecycle, and reads its completion.
 */
import { describe, expect, it, vi } from "vitest";
import {
  closeDevicePairSetup,
  createDevicePairSetupState,
  parseDevicePairSetupCompletion,
  refreshDevicePairSetup,
  setDevicePairSetupAccess,
} from "./device-pair-setup.ts";

type DevicePairSetupState = ReturnType<typeof createDevicePairSetupState>;

function appSetup() {
  return {
    setupId: "APP",
    setupCode: "app-code",
    expiresAtMs: Date.now() + 60_000,
    gatewayUrl: "wss://gateway.example.com",
    auth: "token",
    urlSource: "test",
    access: "control-ui",
  };
}

describe("Núcleo app pairing code on the Devices page", () => {
  it("requests the control-ui bootstrap profile, with its QR, when the Núcleo app is selected", async () => {
    const request = vi.fn().mockResolvedValue(appSetup());
    const state = createDevicePairSetupState({
      client: { request } as unknown as DevicePairSetupState["client"],
      connected: true,
    });
    state.devicePairSetupOpen = true;

    await setDevicePairSetupAccess(state, "control-ui");
    await refreshDevicePairSetup(state);

    expect(request.mock.calls.at(-1)?.slice(0, 2)).toEqual([
      "device.pair.setupCode",
      { bootstrapProfile: "control-ui" },
    ]);
    expect(state.devicePairSetupLifecycle).toMatchObject({
      phase: "waiting",
      access: "control-ui",
    });
    closeDevicePairSetup(state);
  });

  it("reads a completion for a device paired with a Núcleo app code", () => {
    expect(
      parseDevicePairSetupCompletion({
        setupId: "APP",
        deviceId: "d",
        access: "control-ui",
        ts: 1,
      }),
    ).toEqual({ setupId: "APP", access: "control-ui" });
  });
});
