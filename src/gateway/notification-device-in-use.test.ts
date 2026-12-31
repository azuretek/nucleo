import { beforeEach, describe, expect, it, vi } from "vitest";
import { NOTIFICATION_DELIVERY_PREFERENCES_KEY } from "../infra/notification-delivery-preferences.js";
import { ATTENTION_PRESENCE_FRESH_MS, recordAttentionPresence } from "./attention-presence.js";
import { NOT_DEVICE_IN_USE, prepareDeviceInUseGate } from "./notification-device-in-use.js";
import type { GatewayClient } from "./server-methods/client-types.js";

const mocks = vi.hoisted(() => ({
  preferences: new Map<string, unknown>(),
  aliases: new Map<string, string>(),
  catalogReads: 0,
}));

// mock-isolation: profiles and their preferences come from the test table, not the state database.
vi.mock("../state/user-profile-list.js", () => ({
  prepareUserProfileCatalog: async () => {
    mocks.catalogReads += 1;
    return {
      readCurrentIdentity: (profileId: string) => ({
        profileId: mocks.aliases.get(profileId) ?? profileId,
      }),
      release: () => {},
    };
  },
}));
vi.mock("../state/user-preferences.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/user-preferences.js")>()),
  getUserPreferenceValues: async (profileIds: readonly string[], key: string) => ({
    values: new Map(
      key === NOTIFICATION_DELIVERY_PREFERENCES_KEY
        ? profileIds.flatMap((id) =>
            mocks.preferences.has(id) ? [[id, mocks.preferences.get(id)]] : [],
          )
        : [],
    ),
    isCurrent: () => true,
  }),
}));

const NOW = 1_000_000;

function page(
  deviceId: string,
  profileId: string | undefined,
  reports: Array<{ visible: boolean; atMs: number; sessionKey?: string | null }> = [],
  connId = `conn-${deviceId}`,
): GatewayClient {
  const client = {
    connId,
    connect: { role: "operator", device: { id: deviceId } },
    ...(profileId ? { authenticatedUserProfile: { profileId } } : {}),
  } as unknown as GatewayClient;
  for (const { atMs, ...report } of reports) {
    recordAttentionPresence(client, report, atMs);
  }
  return client;
}

const inUse = (profileId: string) => mocks.preferences.set(profileId, { sendTo: "device-in-use" });

async function skippedDevices(
  clients: GatewayClient[],
  targets: Array<{ deviceId: string; profileId: string | null }>,
) {
  const gate = await prepareDeviceInUseGate(clients, NOW);
  return targets.flatMap((target) => (gate(target) === NOT_DEVICE_IN_USE ? [target.deviceId] : []));
}

const ana = (deviceId: string) => ({ deviceId, profileId: "ana" });

beforeEach(() => {
  mocks.preferences.clear();
  mocks.aliases.clear();
  mocks.catalogReads = 0;
});

describe("which of a person's devices is in use", () => {
  it("sends to every device by default, even while one is in use", async () => {
    const clients = [page("desk", "ana", [{ visible: true, atMs: NOW - 1_000 }])];
    await expect(skippedDevices(clients, [ana("desk"), ana("phone")])).resolves.toEqual([]);
  });

  it("sends only to the device in use when one is, and to no other device of that person", async () => {
    inUse("ana");
    const clients = [
      page("desk", "ana", [{ visible: true, atMs: NOW - 1_000 }]),
      page("phone", "ana", [{ visible: false, atMs: NOW - 500 }]),
    ];
    await expect(
      skippedDevices(clients, [ana("desk"), ana("phone"), ana("tablet")]),
    ).resolves.toEqual(["phone", "tablet"]);
  });

  it("sends to all of the person's devices when none is clearly in use", async () => {
    inUse("ana");
    const stale = NOW - ATTENTION_PRESENCE_FRESH_MS - 1;
    const clients = [
      page("desk", "ana", [{ visible: true, atMs: stale }]),
      page("phone", "ana", [{ visible: false, atMs: NOW - 500 }]),
      // A connection that never reported is no evidence of use, however recent its frames.
      { ...page("cli", "ana"), lastInboundFrameAt: NOW } as GatewayClient,
    ];
    await expect(skippedDevices(clients, [ana("desk"), ana("phone"), ana("cli")])).resolves.toEqual(
      [],
    );
  });

  it("picks the device most recently brought to the front when several are in use", async () => {
    inUse("ana");
    const clients = [
      // In front for a minute and still reporting: its latest report is the newest of all.
      page("desk", "ana", [
        { visible: true, atMs: NOW - 20_000 },
        { visible: true, atMs: NOW - 10_000 },
        { visible: true, atMs: NOW - 100 },
      ]),
      page("phone", "ana", [{ visible: true, atMs: NOW - 5_000 }]),
    ];
    await expect(skippedDevices(clients, [ana("desk"), ana("phone")])).resolves.toEqual(["desk"]);
  });

  it("counts a device again from when it returns to the front after going hidden", async () => {
    inUse("ana");
    const clients = [
      page("desk", "ana", [
        { visible: true, atMs: NOW - 20_000 },
        { visible: false, atMs: NOW - 9_000 },
        { visible: true, atMs: NOW - 2_000 },
      ]),
      page("phone", "ana", [{ visible: true, atMs: NOW - 5_000 }]),
    ];
    await expect(skippedDevices(clients, [ana("desk"), ana("phone")])).resolves.toEqual(["phone"]);
  });

  it("breaks a tie by device id, so every transport picks the same device", async () => {
    inUse("ana");
    const reports = [{ visible: true, atMs: NOW - 1_000 }];
    const forward = [page("b-phone", "ana", reports), page("a-desk", "ana", reports)];
    const backward = [page("a-desk", "ana", reports), page("b-phone", "ana", reports)];
    const targets = [ana("a-desk"), ana("b-phone")];
    await expect(skippedDevices(forward, targets)).resolves.toEqual(["b-phone"]);
    await expect(skippedDevices(backward, targets)).resolves.toEqual(["b-phone"]);
  });

  it("decides each person by their own devices and their own setting", async () => {
    inUse("ana");
    mocks.aliases.set("ana-alias", "ana");
    const clients = [
      page("ana-desk", "ana-alias", [{ visible: true, atMs: NOW - 1_000 }]),
      page("bo-desk", "bo", [{ visible: true, atMs: NOW - 1_000 }]),
    ];
    await expect(
      skippedDevices(clients, [
        ana("ana-desk"),
        ana("ana-phone"),
        { deviceId: "bo-phone", profileId: "bo" },
        { deviceId: "shared", profileId: null },
      ]),
    ).resolves.toEqual(["ana-phone"]);
  });

  it("reads nothing when no signed-in page is in front", async () => {
    inUse("ana");
    const gate = await prepareDeviceInUseGate(
      [page("desk", undefined, [{ visible: true, atMs: NOW - 1_000 }])],
      NOW,
    );
    expect(gate(ana("phone"))).toBeUndefined();
    expect(mocks.catalogReads).toBe(0);
  });
});
