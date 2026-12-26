import { beforeEach, describe, expect, it, vi } from "vitest";
import { NOTIFICATION_DELIVERY_PREFERENCES_KEY } from "../infra/notification-delivery-preferences.js";
import type { BoundWebPushSubscription } from "../infra/push-web.js";
import {
  noteAttentionDelivered,
  resetAttentionWithdrawalsForTest,
  takePendingWebPushWithdrawals,
  withdrawViewedThread,
} from "./attention-withdraw.js";
import type { GatewayClient } from "./server-methods/client-types.js";

const mocks = vi.hoisted(() => ({
  preferences: new Map<string, unknown>(),
}));

// mock-isolation: profiles and their preferences come from the test table, not the state database.
vi.mock("../state/user-profile-list.js", () => ({
  prepareUserProfileCatalog: async () => ({
    readCurrentIdentity: (profileId: string) => ({ profileId }),
    release: () => {},
  }),
}));
vi.mock("../state/user-preferences.js", () => ({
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

const SESSION = "agent:research:taxes";
const TAG = "openclaw-agent-finished-run-7";

function subscription(deviceId: string, host: string, profileId = "ana"): BoundWebPushSubscription {
  return {
    subscriptionId: `subscription-${deviceId}`,
    endpoint: `https://${host}/send/${deviceId}`,
    keys: { p256dh: "p256dh", auth: "auth" },
    createdAtMs: 1,
    updatedAtMs: 1,
    deviceId,
    userProfileId: profileId,
    devicePreferences: { enabled: true, label: "" },
  };
}

function connection(deviceId: string, profileId: string): GatewayClient {
  return {
    connId: `conn-${deviceId}`,
    connect: { role: "operator", device: { id: deviceId } },
    authenticatedUserProfile: { profileId },
  } as unknown as GatewayClient;
}

const laptop = subscription("laptop", "fcm.googleapis.com");
const ipad = subscription("ipad", "web.push.apple.com");
const desk = subscription("desk", "updates.push.services.mozilla.com");

function setup() {
  const broadcasts: Array<{ connIds: string[]; payload: unknown }> = [];
  const sends: Array<{ subscriptions: string[]; payload: unknown }> = [];
  const deskPage = connection("desk", "ana");
  const clients = [deskPage, connection("laptop", "ana"), connection("bo-desk", "bo")];
  const withdraw = (viewer: GatewayClient, sessionKey = SESSION) =>
    withdrawViewedThread({
      viewer,
      sessionKey,
      listClients: () => clients,
      broadcast: (connIds, payload) =>
        broadcasts.push({
          connIds: [...connIds].toSorted((left, right) => left.localeCompare(right)),
          payload,
        }),
      prepareSender:
        async () =>
        async ({ subscriptions, payload }) => {
          sends.push({
            subscriptions: subscriptions.map((entry) => entry.subscriptionId),
            payload,
          });
          return subscriptions.map((entry) => ({ ok: true, subscriptionId: entry.subscriptionId }));
        },
    });
  return { broadcasts, sends, withdraw, viewer: deskPage };
}

function deliverEverywhere() {
  for (const entry of [laptop, ipad, desk]) {
    noteAttentionDelivered({ profileId: "ana", thread: SESSION, tag: TAG, subscription: entry });
  }
  noteAttentionDelivered({ profileId: "ana", thread: SESSION, tag: "openclaw-question-q-1" });
}

beforeEach(() => {
  resetAttentionWithdrawalsForTest();
  mocks.preferences.clear();
});

describe("withdrawing a notification once its item is viewed", () => {
  it("leaves other devices alone by default, as before", async () => {
    deliverEverywhere();
    const { broadcasts, sends, withdraw, viewer } = setup();
    await expect(withdraw(viewer)).resolves.toEqual({ pages: 0, pushed: 0, deferred: 0 });
    expect(broadcasts).toEqual([]);
    expect(sends).toEqual([]);
  });

  it("withdraws from every device of the viewer, by transport, when set to every device", async () => {
    mocks.preferences.set("ana", { clearWhenViewed: "every-device" });
    deliverEverywhere();
    const { broadcasts, sends, withdraw, viewer } = setup();
    await expect(withdraw(viewer)).resolves.toEqual({ pages: 2, pushed: 1, deferred: 1 });
    const withdrawal = { thread: SESSION, tags: [TAG, "openclaw-question-q-1"] };
    // Open pages close their banners, page notices and service worker notices by thread and tag.
    expect(broadcasts).toEqual([{ connIds: ["conn-desk", "conn-laptop"], payload: withdrawal }]);
    // A browser push service takes a silent withdraw; the viewing device clears itself.
    expect(sends).toEqual([
      { subscriptions: ["subscription-laptop"], payload: { type: "withdraw", ...withdrawal } },
    ]);
    // Safari revokes a subscription that receives pushes without showing anything, so its
    // withdraw rides on the next notification instead.
    expect(takePendingWebPushWithdrawals("subscription-ipad")).toEqual([withdrawal]);
    expect(takePendingWebPushWithdrawals("subscription-ipad")).toEqual([]);
  });

  it("withdraws once, however often the page repeats that it shows the session", async () => {
    mocks.preferences.set("ana", { clearWhenViewed: "every-device" });
    deliverEverywhere();
    const { broadcasts, sends, withdraw, viewer } = setup();
    await Promise.all([withdraw(viewer), withdraw(viewer)]);
    await withdraw(viewer);
    expect(broadcasts).toHaveLength(1);
    expect(sends).toHaveLength(1);
  });

  it("never withdraws another person's notifications, or another session's", async () => {
    mocks.preferences.set("ana", { clearWhenViewed: "every-device" });
    mocks.preferences.set("bo", { clearWhenViewed: "every-device" });
    deliverEverywhere();
    const { broadcasts, sends, withdraw } = setup();
    await expect(withdraw(connection("bo-desk", "bo"))).resolves.toEqual({
      pages: 0,
      pushed: 0,
      deferred: 0,
    });
    await withdraw(connection("desk", "ana"), "agent:research:other");
    expect(broadcasts).toEqual([]);
    expect(sends).toEqual([]);
  });
});
