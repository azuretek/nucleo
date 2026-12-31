import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PairedDevice } from "../../infra/device-pairing.js";
import type { NativePushRegistration } from "../../infra/push-native.js";
import { listManualDevicePairing } from "./devices.js";

const mocks = vi.hoisted(() => ({
  paired: [] as PairedDevice[],
  registrations: [] as NativePushRegistration[],
  storeFails: false,
}));

// mock-isolation: the pairing list and the push registrations are test tables, so no state dir.
vi.mock("../../infra/device-pairing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/device-pairing.js")>()),
  listDevicePairing: async () => ({ pending: [], paired: mocks.paired }),
}));
vi.mock("../../infra/push-native.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/push-native.js")>()),
  listNativePushRegistrations: async () => {
    if (mocks.storeFails) {
      throw new Error("store unreadable");
    }
    return mocks.registrations;
  },
}));

const KEY = Buffer.alloc(32, 9).toString("base64url");
const admin = { callerDeviceId: null, isAdminCaller: true } as never;
const context = {
  hasConnectedClientsForDevice: () => false,
  getRuntimeConfig: () => ({}),
} as never;

function paired(deviceId: string): PairedDevice {
  return {
    deviceId,
    publicKey: "pk-" + deviceId,
    displayName: deviceId,
    platform: "iPhone",
    role: "operator",
    roles: ["operator"],
    scopes: ["operator.read"],
    createdAtMs: 1,
    approvedAtMs: 1,
  } as PairedDevice;
}

function registration(
  deviceId: string,
  client?: NativePushRegistration["client"],
): NativePushRegistration {
  return {
    deviceId,
    userProfileId: null,
    platform: "ios",
    token: "fcm:" + deviceId,
    key: KEY,
    ticket: "v1.ticket",
    relayUrl: "https://relay.example.test/relay",
    registeredAtMs: 1,
    ...(client ? { client } : {}),
  };
}

const app = { id: "nucleo-mobile", product: "Núcleo", version: "0.0.1-dev.450" };

beforeEach(() => {
  mocks.paired = [paired("phone"), paired("laptop")];
  mocks.registrations = [];
  mocks.storeFails = false;
});

describe("device.pair.list names the app each device registered native push from", () => {
  it("adds the app a device's registration named, and only that, to that device", async () => {
    mocks.registrations = [registration("phone", app), registration("tablet", app)];
    const list = await listManualDevicePairing(admin, context);
    const phone = list.paired.find((device) => device.deviceId === "phone");
    const laptop = list.paired.find((device) => device.deviceId === "laptop");
    expect(phone?.client).toEqual(app);
    expect(laptop).not.toHaveProperty("client");
    // Nothing else from the registration leaves the store: no token, key or ticket.
    expect(JSON.stringify(list)).not.toContain(KEY);
    expect(JSON.stringify(list)).not.toContain("fcm:phone");
    expect(JSON.stringify(list)).not.toContain("v1.ticket");
  });

  it("names no app for a device whose registration named none", async () => {
    mocks.registrations = [registration("phone")];
    const list = await listManualDevicePairing(admin, context);
    expect(list.paired.every((device) => device.client === undefined)).toBe(true);
  });

  it("still answers, naming no app, when the registration store cannot be read", async () => {
    mocks.storeFails = true;
    const list = await listManualDevicePairing(admin, context);
    expect(list.paired.map((device) => device.deviceId)).toEqual(["phone", "laptop"]);
    expect(list.paired.every((device) => device.client === undefined)).toBe(true);
  });
});
