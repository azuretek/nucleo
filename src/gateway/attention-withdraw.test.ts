import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { NOTIFICATION_DELIVERY_PREFERENCES_KEY } from "../infra/notification-delivery-preferences.js";
import type { BoundWebPushSubscription, WebPushNotificationSender } from "../infra/push-web.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { setCanonicalUserPreferences } from "../state/user-preferences.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { forgetAttentionWithdrawCacheForTest } from "./attention-withdraw-state.js";
import {
  noteAttentionDelivered,
  prepareCarriedWithdrawals,
  withdrawViewedThread,
} from "./attention-withdraw.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import { pushHandlers } from "./server-methods/push.js";

const SESSION = "agent:research:taxes";
const TAG = "openclaw-agent-finished-run-7";
const QUESTION = "openclaw-question-q-1";
const NO_RELAY = () => ({ gateway: { push: { native: { relayUrl: null } } } }) as OpenClawConfig;

let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
let ana: string;
let bo: string;

function connection(
  deviceId: string,
  profileId: string,
  connId = `conn-${deviceId}`,
): GatewayClient {
  return {
    connId,
    connect: { role: "operator", scopes: ["operator.read"], device: { id: deviceId } },
    authenticatedUserProfile: { profileId },
  } as unknown as GatewayClient;
}

function subscription(deviceId: string, profileId: string): BoundWebPushSubscription {
  return {
    subscriptionId: `subscription-${deviceId}`,
    endpoint: `https://fcm.googleapis.com/send/${deviceId}`,
    keys: { p256dh: "p256dh", auth: "auth" },
    createdAtMs: 1,
    updatedAtMs: 1,
    deviceId,
    userProfileId: profileId,
    devicePreferences: { enabled: true, label: "" },
  };
}

async function since(client: GatewayClient, cursor?: string) {
  let reply: { ok: boolean; payload?: unknown; error?: unknown } | undefined;
  await pushHandlers["attention.withdrawals.since"]!({
    req: {} as never,
    params: (cursor === undefined ? {} : { cursor }) as never,
    respond: (ok, payload, error) => {
      reply = { ok, payload, error };
    },
    context: {} as never,
    client,
    isWebchatConnect: () => false,
  });
  expect(reply?.ok, JSON.stringify(reply?.error)).toBe(true);
  return reply?.payload as {
    withdrawals: Array<{ thread: string; tags: string[]; at: number }>;
    cursor: string;
    complete: boolean;
  };
}

function restart() {
  forgetAttentionWithdrawCacheForTest();
  closeOpenClawStateDatabaseForTest();
}

async function deliverEverywhere(person = ana) {
  await noteAttentionDelivered([
    { profileId: person, deviceId: "laptop", transport: "web", thread: SESSION, tag: TAG },
    { profileId: person, deviceId: "desk", transport: "local", thread: SESSION, tag: QUESTION },
    { profileId: person, deviceId: "phone", transport: "native", thread: SESSION, tag: TAG },
  ]);
}

function viewOn(deviceId: string, profileId = ana, sessionKey = SESSION) {
  const viewer = connection(deviceId, profileId);
  const broadcasts: Array<{ connIds: string[]; payload: unknown }> = [];
  const clients = [
    connection("laptop", ana),
    connection("desk", ana),
    connection("tablet", ana),
    connection("bo-desk", bo),
  ];
  return {
    broadcasts,
    run: () =>
      withdrawViewedThread({
        viewer,
        sessionKey,
        listClients: () => clients,
        broadcast: (connIds, payload) =>
          broadcasts.push({
            connIds: [...connIds].toSorted((left, right) => left.localeCompare(right)),
            payload,
          }),
        getRuntimeConfig: NO_RELAY,
      }),
  };
}

beforeEach(async () => {
  state = await createOpenClawTestState({ layout: "state-only", prefix: "attention-withdraw-" });
  ana = ensureProfileForEmail("ana@example.test").id;
  bo = ensureProfileForEmail("bo@example.test").id;
  forgetAttentionWithdrawCacheForTest();
});

afterEach(async () => {
  restart();
  await state.cleanup();
});

async function everyDevice(profileId: string) {
  await setCanonicalUserPreferences(profileId, {
    [NOTIFICATION_DELIVERY_PREFERENCES_KEY]: { clearWhenViewed: "every-device" },
  });
}

describe("withdrawals survive a Gateway restart", () => {
  it("reloads what was delivered and still fans the withdrawal out after a restart", async () => {
    await everyDevice(ana);
    await deliverEverywhere();
    restart();

    const view = viewOn("tablet");
    await expect(view.run()).resolves.toEqual({ pages: 3, phones: 0, logged: 3 });
    expect(view.broadcasts).toEqual([
      {
        connIds: ["conn-desk", "conn-laptop", "conn-tablet"],
        payload: { thread: SESSION, tags: [TAG, QUESTION], at: expect.any(Number) },
      },
    ]);
    restart();

    for (const [device, tags] of [
      ["laptop", [TAG]],
      ["desk", [QUESTION]],
      ["phone", [TAG]],
    ] as const) {
      const page = await since(connection(device, ana));
      expect(page.withdrawals).toEqual([{ thread: SESSION, tags, at: expect.any(Number) }]);
      expect(page.complete).toBe(true);
    }
  });

  it("withdraws once, however often the page repeats that it shows the session", async () => {
    await everyDevice(ana);
    await deliverEverywhere();
    const view = viewOn("tablet");
    await Promise.all([view.run(), view.run()]);
    restart();
    await view.run();
    expect(view.broadcasts).toHaveLength(1);
    expect((await since(connection("laptop", ana))).withdrawals).toHaveLength(1);
  });

  it("clears only the phones by default and leaves the browsers' notices alone", async () => {
    await deliverEverywhere();
    const view = viewOn("tablet");
    await expect(view.run()).resolves.toEqual({ pages: 0, phones: 0, logged: 1 });
    expect(view.broadcasts).toEqual([]);
    expect((await since(connection("phone", ana))).withdrawals).toHaveLength(1);
    expect((await since(connection("laptop", ana))).withdrawals).toEqual([]);
  });

  it("never withdraws another person's notifications, or another session's", async () => {
    await everyDevice(ana);
    await everyDevice(bo);
    await deliverEverywhere();
    await expect(viewOn("bo-desk", bo).run()).resolves.toEqual({ pages: 0, phones: 0, logged: 0 });
    await expect(viewOn("tablet", ana, "agent:research:other").run()).resolves.toEqual({
      pages: 0,
      phones: 0,
      logged: 0,
    });
    expect((await since(connection("laptop", ana))).withdrawals).toEqual([]);
  });
});

describe("attention.withdrawals.since", () => {
  it("answers an empty page when nothing was withdrawn", async () => {
    await expect(since(connection("laptop", ana))).resolves.toEqual({
      withdrawals: [],
      cursor: "0",
      complete: true,
    });
  });

  it("returns only the calling person's calling device, and moves its cursor forward", async () => {
    await everyDevice(ana);
    await everyDevice(bo);
    await deliverEverywhere(ana);
    await deliverEverywhere(bo);
    await viewOn("tablet", ana).run();
    const first = await since(connection("laptop", ana));
    expect(first.withdrawals).toHaveLength(1);
    await expect(since(connection("laptop", ana), first.cursor)).resolves.toEqual({
      withdrawals: [],
      cursor: first.cursor,
      complete: true,
    });
    expect((await since(connection("laptop", bo))).withdrawals).toEqual([]);
    expect((await since(connection("tablet", ana))).withdrawals).toEqual([]);

    await noteAttentionDelivered([
      {
        profileId: ana,
        deviceId: "laptop",
        transport: "web",
        thread: "agent:research:next",
        tag: "t",
      },
    ]);
    await viewOn("tablet", ana, "agent:research:next").run();
    const next = await since(connection("laptop", ana), first.cursor);
    expect(next.withdrawals.map(({ thread }) => thread)).toEqual(["agent:research:next"]);
    expect(Number(next.cursor)).toBeGreaterThan(Number(first.cursor));
  });

  it("reads from the start again when a cursor is ahead of this Gateway", async () => {
    await everyDevice(ana);
    await deliverEverywhere();
    await viewOn("tablet").run();
    expect((await since(connection("laptop", ana), "999999")).withdrawals).toHaveLength(1);
  });
});

describe("browsers get no push that shows nothing", () => {
  it("sends no push when it withdraws, and carries the withdrawal on the next notification", async () => {
    await everyDevice(ana);
    const send = vi.fn<WebPushNotificationSender>(async ({ subscriptions }) =>
      subscriptions.map((entry) => ({ ok: true, subscriptionId: entry.subscriptionId })),
    );
    await deliverEverywhere();
    await viewOn("tablet").run();
    expect(send).not.toHaveBeenCalled();
    restart();

    const targets = [subscription("laptop", ana), subscription("tablet", ana)];
    const carry = (await prepareCarriedWithdrawals(targets)).carry(send);
    await carry({
      subscriptions: targets,
      payload: { title: "Agent finished", body: "Reply ready", tag: "openclaw-next", thread: "x" },
    });
    const payloads = Object.fromEntries(
      send.mock.calls.map(([call]) => [call.subscriptions[0]?.subscriptionId, call.payload]),
    );
    expect(payloads["subscription-laptop"]).toMatchObject({
      title: "Agent finished",
      at: expect.any(Number),
      withdraw: [{ thread: SESSION, tags: [TAG], at: expect.any(Number) }],
    });
    expect(payloads["subscription-tablet"]).not.toHaveProperty("withdraw");
    for (const [call] of send.mock.calls) {
      expect(call.payload.title).toBeTruthy();
    }
  });
});
