import { normalizeOptionalString } from "@openclaw/normalization-core";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  NOTIFICATION_DELIVERY_PREFERENCES_KEY,
  normalizeNotificationDeliveryPreferences,
} from "../infra/notification-delivery-preferences.js";
import type { NativePushRelayFetch } from "../infra/push-native.js";
import type {
  BoundWebPushSubscription,
  WebPushNotificationSender,
  WebPushWithdrawal,
} from "../infra/push-web.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getUserPreferenceValues } from "../state/user-preferences.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import {
  mayHoldAttentionThread,
  persistAttentionDeliveries,
  persistAttentionWithdrawal,
  readPersistedWithdrawalsSince,
  readRecentPersistedWithdrawals,
} from "./attention-withdraw-state.js";
import type { AttentionSinceResult, AttentionTransport } from "./attention-withdraw-store.js";
import { sendNativeClearNotices } from "./native-attention-clear.js";
import type { GatewayClient } from "./server-methods/client-types.js";

type WebPushTarget = Parameters<WebPushNotificationSender>[0]["subscriptions"][number];

export const ATTENTION_WITHDRAW_EVENT = "attention.withdraw";
const CARRIED_BYTES = 1_200;
const log = createSubsystemLogger("gateway/notifications");

async function readCanonicalProfiles(
  references: Iterable<string>,
): Promise<Map<string, string | undefined>> {
  const ids = [...new Set(references)];
  const resolved = new Map<string, string | undefined>();
  if (ids.length === 0) {
    return resolved;
  }
  const catalog = await prepareUserProfileCatalog();
  try {
    for (const id of ids) {
      try {
        resolved.set(id, catalog.readCurrentIdentity(id)?.profileId);
      } catch {
        resolved.set(id, undefined);
      }
    }
  } finally {
    catalog.release();
  }
  return resolved;
}

async function personsOf(references: ReadonlyArray<string | null | undefined>): Promise<string[]> {
  const ids = references.map((reference) => normalizeOptionalString(reference ?? undefined));
  const canonical = await readCanonicalProfiles(ids.filter((id): id is string => Boolean(id)));
  return ids.map((id) => (id ? (canonical.get(id) ?? id) : ""));
}

async function personOf(reference: string | null | undefined): Promise<string> {
  return (await personsOf([reference]))[0] ?? "";
}

export async function noteAttentionDelivered(
  deliveries: ReadonlyArray<{
    profileId: string | null | undefined;
    deviceId: string | null | undefined;
    transport: AttentionTransport;
    thread: string;
    tag: string;
  }>,
): Promise<void> {
  const reached = deliveries.flatMap((delivery) => {
    const device = normalizeOptionalString(delivery.deviceId ?? undefined);
    return device ? [{ ...delivery, device }] : [];
  });
  if (reached.length === 0) {
    return;
  }
  try {
    const persons = await personsOf(reached.map((delivery) => delivery.profileId));
    await persistAttentionDeliveries(
      reached.map((delivery, index) => ({
        person: persons[index] ?? "",
        device: delivery.device,
        transport: delivery.transport,
        thread: delivery.thread,
        tag: delivery.tag,
      })),
    );
  } catch (error) {
    log.warn("attention delivery could not be recorded", { error: formatErrorMessage(error) });
  }
}

export async function withdrawViewedThread(params: {
  viewer: Pick<GatewayClient, "connect" | "authenticatedUserProfile">;
  sessionKey: string;
  listClients: () => Iterable<
    Pick<GatewayClient, "connId" | "invalidated" | "connect" | "authenticatedUserProfile">
  >;
  broadcast: (connIds: ReadonlySet<string>, payload: WebPushWithdrawal & { at: number }) => void;
  getRuntimeConfig: () => OpenClawConfig;
  baseDir?: string;
  fetchImpl?: NativePushRelayFetch;
}): Promise<{ pages: number; phones: number; logged: number }> {
  const none = { pages: 0, phones: 0, logged: 0 };
  const thread = params.sessionKey;
  try {
    if (!(await mayHoldAttentionThread(thread))) {
      return none;
    }
    const person = await personOf(params.viewer.authenticatedUserProfile?.profileId);
    const { values } = await getUserPreferenceValues(
      person ? [person] : [],
      NOTIFICATION_DELIVERY_PREFERENCES_KEY,
    );
    const at = Date.now();
    const result = await persistAttentionWithdrawal({
      person,
      thread,
      viewerDevice: normalizeOptionalString(params.viewer.connect.device?.id) ?? null,
      includeBrowsers:
        Boolean(person) &&
        normalizeNotificationDeliveryPreferences(values.get(person)).clearWhenViewed ===
          "every-device",
      at,
    });
    const connIds = new Set<string>();
    if (result.browsers) {
      const clients = [...params.listClients()].flatMap((client) =>
        client.connId && !client.invalidated && client.connect.device?.id
          ? [{ connId: client.connId, profileId: client.authenticatedUserProfile?.profileId }]
          : [],
      );
      const persons = await personsOf(clients.map((client) => client.profileId));
      clients.forEach((client, index) => {
        if (persons[index] === person) {
          connIds.add(client.connId);
        }
      });
      if (connIds.size > 0) {
        params.broadcast(connIds, { thread, tags: result.tags, at });
      }
    }
    const phones = await sendNativeClearNotices({
      deviceIds: result.nativeDevices,
      thread,
      getRuntimeConfig: params.getRuntimeConfig,
      ...(params.baseDir ? { baseDir: params.baseDir } : {}),
      ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    });
    return { pages: connIds.size, phones, logged: result.logged };
  } catch (error) {
    log.warn("attention withdraw could not complete", { error: formatErrorMessage(error) });
    return none;
  }
}

export async function readAttentionWithdrawalsSince(params: {
  client: Pick<GatewayClient, "connect" | "authenticatedUserProfile">;
  cursor: string | undefined;
}): Promise<{
  withdrawals: AttentionSinceResult["withdrawals"];
  cursor: string;
  complete: boolean;
}> {
  const device = normalizeOptionalString(params.client.connect.device?.id);
  const parsed = /^\d{1,15}$/u.test(params.cursor ?? "") ? Number(params.cursor) : null;
  if (!device) {
    return { withdrawals: [], cursor: String(parsed ?? 0), complete: true };
  }
  const result = await readPersistedWithdrawalsSince({
    person: await personOf(params.client.authenticatedUserProfile?.profileId),
    device,
    cursor: parsed,
    now: Date.now(),
  });
  return { ...result, cursor: String(result.cursor) };
}

function fitCarried(withdrawals: WebPushWithdrawal[]): WebPushWithdrawal[] {
  const kept = [...withdrawals];
  while (kept.length > 0 && JSON.stringify(kept).length > CARRIED_BYTES) {
    kept.shift();
  }
  return kept;
}

function isBound(subscription: WebPushTarget): subscription is BoundWebPushSubscription {
  return "deviceId" in subscription && typeof subscription.deviceId === "string";
}

export type CarriedAttentionWithdrawals = {
  /**
   * Wraps a prepared sender so each push carries its device's newest withdrawals. The returned
   * sender is synchronous up to the provider call, so it runs inside a final authority fence.
   */
  carry: (send: WebPushNotificationSender) => WebPushNotificationSender;
};

/**
 * Reads the newest withdrawals for candidate subscriptions. Every await happens here, in the
 * preparation phase, so nothing yields between a caller's final authority fence and the send.
 */
export async function prepareCarriedWithdrawals(
  subscriptions: readonly WebPushTarget[],
  now = Date.now(),
): Promise<CarriedAttentionWithdrawals> {
  const bound = subscriptions.filter(isBound);
  const prepared = new Map<
    string,
    { deviceId: string; userProfileId: string | null; withdraw: WebPushWithdrawal[] }
  >();
  try {
    const persons = await personsOf(bound.map((subscription) => subscription.userProfileId));
    const recent = await readRecentPersistedWithdrawals(
      bound.map((subscription, index) => ({
        person: persons[index] ?? "",
        device: subscription.deviceId,
      })),
      now,
    );
    bound.forEach((subscription, index) => {
      prepared.set(subscription.subscriptionId, {
        deviceId: subscription.deviceId,
        userProfileId: subscription.userProfileId,
        withdraw: fitCarried(recent[index] ?? []),
      });
    });
  } catch (error) {
    log.warn("attention withdrawals could not be read for a push", {
      error: formatErrorMessage(error),
    });
  }
  const carriedFor = (subscription: WebPushTarget) => {
    const entry = prepared.get(subscription.subscriptionId);
    return entry &&
      isBound(subscription) &&
      entry.deviceId === subscription.deviceId &&
      entry.userProfileId === subscription.userProfileId
      ? entry.withdraw
      : [];
  };
  return {
    carry: (send) => (params) => {
      const at = Date.now();
      const groups = new Map<
        string,
        { withdraw: WebPushWithdrawal[]; subscriptions: (typeof params.subscriptions)[number][] }
      >();
      for (const subscription of params.subscriptions) {
        const withdraw = carriedFor(subscription);
        const key = JSON.stringify(withdraw);
        const group = groups.get(key) ?? { withdraw, subscriptions: [] };
        group.subscriptions.push(subscription);
        groups.set(key, group);
      }
      return Promise.all(
        [...groups.values()].map(({ withdraw, subscriptions: grouped }) =>
          send({
            ...params,
            subscriptions: grouped,
            payload: { ...params.payload, at, ...(withdraw.length > 0 ? { withdraw } : {}) },
          }),
        ),
      ).then((results) => results.flat());
    },
  };
}

/** Reads and attaches in one call, for a sender that has no authority fence of its own. */
export function carryAttentionWithdrawals(
  send: WebPushNotificationSender,
): WebPushNotificationSender {
  return async (params) =>
    (await prepareCarriedWithdrawals(params.subscriptions)).carry(send)(params);
}
