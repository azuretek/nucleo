import { normalizeOptionalString } from "@openclaw/normalization-core";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import {
  NOTIFICATION_DELIVERY_PREFERENCES_KEY,
  normalizeNotificationDeliveryPreferences,
} from "../infra/notification-delivery-preferences.js";
import {
  prepareWebPushNotificationSender,
  type BoundWebPushSubscription,
  type WebPushWithdrawal,
} from "../infra/push-web.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getUserPreferenceValues } from "../state/user-preferences.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { recordNotificationDecision } from "./notification-decision-telemetry.js";
import type { GatewayClient } from "./server-methods/client-types.js";

export const ATTENTION_WITHDRAW_EVENT = "attention.withdraw";
const WITHDRAW_CATEGORY = "withdraw";
const WITHDRAW_TTL_SECONDS = 5 * 60;
const THREADS_PER_PROFILE = 64;
const PENDING_PER_SUBSCRIPTION = 16;
const log = createSubsystemLogger("gateway/web-push");

type DeliveredThread = {
  tags: Set<string>;
  subscriptions: Map<string, BoundWebPushSubscription>;
};

const delivered = new Map<string, Map<string, DeliveredThread>>();
const pending = new Map<string, Map<string, Set<string>>>();

function touch<T>(entries: Map<string, T>, key: string, create: () => T, limit: number): T {
  const entry = entries.get(key) ?? create();
  entries.delete(key);
  entries.set(key, entry);
  for (const oldest of entries.keys()) {
    if (entries.size <= limit) {
      break;
    }
    entries.delete(oldest);
  }
  return entry;
}

export function noteAttentionDelivered(params: {
  profileId: string | null | undefined;
  thread: string;
  tag: string;
  subscription?: BoundWebPushSubscription;
}): void {
  if (!params.profileId) {
    return;
  }
  const threads = delivered.get(params.profileId) ?? new Map<string, DeliveredThread>();
  delivered.set(params.profileId, threads);
  const entry = touch(
    threads,
    params.thread,
    () => ({ tags: new Set<string>(), subscriptions: new Map() }),
    THREADS_PER_PROFILE,
  );
  entry.tags.add(params.tag);
  if (params.subscription) {
    entry.subscriptions.set(params.subscription.subscriptionId, params.subscription);
  }
}

export function takePendingWebPushWithdrawals(subscriptionId: string): WebPushWithdrawal[] {
  const threads = pending.get(subscriptionId);
  pending.delete(subscriptionId);
  return [...(threads ?? [])].map(([thread, tags]) => ({ thread, tags: [...tags] }));
}

export function resetAttentionWithdrawalsForTest(): void {
  delivered.clear();
  pending.clear();
}

function waitsForNextNotification(endpoint: string): boolean {
  try {
    const host = new URL(endpoint).hostname;
    return host === "push.apple.com" || host.endsWith(".push.apple.com");
  } catch {
    return true;
  }
}

function deferWithdrawal(subscriptionId: string, withdrawal: WebPushWithdrawal): void {
  const threads = pending.get(subscriptionId) ?? new Map<string, Set<string>>();
  pending.set(subscriptionId, threads);
  const tags = touch(threads, withdrawal.thread, () => new Set<string>(), PENDING_PER_SUBSCRIPTION);
  for (const tag of withdrawal.tags) {
    tags.add(tag);
  }
}

export async function withdrawViewedThread(params: {
  viewer: Pick<GatewayClient, "connect" | "authenticatedUserProfile">;
  sessionKey: string;
  listClients: () => Iterable<
    Pick<GatewayClient, "connId" | "invalidated" | "connect" | "authenticatedUserProfile">
  >;
  broadcast: (connIds: ReadonlySet<string>, payload: WebPushWithdrawal) => void;
  prepareSender?: () => ReturnType<typeof prepareWebPushNotificationSender>;
}): Promise<{ pages: number; pushed: number; deferred: number }> {
  const none = { pages: 0, pushed: 0, deferred: 0 };
  const thread = params.sessionKey;
  const reference = normalizeOptionalString(params.viewer.authenticatedUserProfile?.profileId);
  if (!reference || ![...delivered.values()].some((threads) => threads.has(thread))) {
    return none;
  }
  const startedAtMs = Date.now();
  try {
    const catalog = await prepareUserProfileCatalog();
    const canonical = (id: string) => {
      try {
        return catalog.readCurrentIdentity(id)?.profileId;
      } catch {
        return undefined;
      }
    };
    let profileId: string | undefined;
    const connIds = new Set<string>();
    try {
      profileId = canonical(reference);
      for (const client of profileId ? params.listClients() : []) {
        const id = normalizeOptionalString(client.authenticatedUserProfile?.profileId);
        if (
          client.connId &&
          !client.invalidated &&
          client.connect.device?.id &&
          id &&
          canonical(id) === profileId
        ) {
          connIds.add(client.connId);
        }
      }
    } finally {
      catalog.release();
    }
    if (!profileId || !delivered.get(profileId)?.has(thread)) {
      return none;
    }
    const { values } = await getUserPreferenceValues(
      [profileId],
      NOTIFICATION_DELIVERY_PREFERENCES_KEY,
    );
    if (
      normalizeNotificationDeliveryPreferences(values.get(profileId)).clearWhenViewed !==
      "every-device"
    ) {
      return none;
    }
    const entry = delivered.get(profileId)?.get(thread);
    if (!entry) {
      return none;
    }
    delivered.get(profileId)?.delete(thread);
    const withdrawal = { thread, tags: [...entry.tags] };
    if (connIds.size > 0) {
      params.broadcast(connIds, withdrawal);
    }
    const viewerDevice = normalizeOptionalString(params.viewer.connect.device?.id);
    const now: BoundWebPushSubscription[] = [];
    let deferred = 0;
    for (const subscription of entry.subscriptions.values()) {
      if (subscription.deviceId === viewerDevice) {
        continue;
      }
      if (waitsForNextNotification(subscription.endpoint)) {
        deferWithdrawal(subscription.subscriptionId, withdrawal);
        deferred += 1;
        log.info("web push decision", {
          category: WITHDRAW_CATEGORY,
          decision: "skipped",
          reason: "next-notification",
        });
        recordNotificationDecision({
          transport: "web",
          category: WITHDRAW_CATEGORY,
          outcome: "skipped",
          reason: "next-notification",
          startedAtMs,
        });
      } else {
        now.push(subscription);
      }
    }
    let pushed = 0;
    if (now.length > 0) {
      const sender = await (params.prepareSender ?? prepareWebPushNotificationSender)();
      const results = await sender({
        subscriptions: now,
        payload: { type: "withdraw", ...withdrawal },
        deliveryOptions: { TTL: WITHDRAW_TTL_SECONDS, urgency: "normal" },
      });
      for (const result of results) {
        const outcome = result.ok ? "sent" : "failed";
        pushed += result.ok ? 1 : 0;
        log.info("web push decision", {
          category: WITHDRAW_CATEGORY,
          decision: outcome,
          ...(result.ok ? {} : { reason: "push-error" }),
        });
        recordNotificationDecision({
          transport: "web",
          category: WITHDRAW_CATEGORY,
          outcome,
          ...(result.ok ? {} : { reason: "push-error" }),
          startedAtMs,
        });
      }
    }
    return { pages: connIds.size, pushed, deferred };
  } catch (error) {
    log.warn("attention withdraw could not complete", { error: formatErrorMessage(error) });
    return none;
  }
}
