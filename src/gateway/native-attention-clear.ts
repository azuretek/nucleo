// Clears a session's delivered native alerts once that session is viewed (rule 5 in
// src/shared/attention-rules.ts). The native destination notes each thread it delivered to a
// device; when a page of the same person reports that session in front, every phone of theirs that
// holds an alert in that thread is sent a sealed clear notice, once. Only a shell whose registration
// accepts `clear` is sent one: an older shell cannot open a notice without a title and would show
// the relay's placeholder alert instead. Each clear logs one decision line, as an alert does.
import { normalizeOptionalString } from "@openclaw/normalization-core";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  listNativePushRegistrations,
  nativePushClearNotice,
  resolveNativePushRelayUrl,
  sealNativePushNotice,
  sendNativePushThroughRelay,
  type NativePushRegistration,
  type NativePushRelayFetch,
} from "../infra/push-native.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { recordNotificationDecision } from "./notification-decision-telemetry.js";
import type { GatewayClient } from "./server-methods/client-types.js";

const log = createSubsystemLogger("gateway/native-push");
/** The decision category a clear is counted under; an alert's is its own category. */
export const NATIVE_CLEAR_CATEGORY = "clear";
/** Enough threads per device for a busy day; the oldest is forgotten first. */
const DELIVERED_THREADS_PER_DEVICE = 64;

type DeliveredThreads = { userProfileId: string | null; threads: Set<string> };
const delivered = new Map<string, DeliveredThreads>();

/** Notes that `registration`'s device was sent an alert in `thread`, so viewing it clears it. */
export function noteNativeThreadDelivered(
  registration: Pick<NativePushRegistration, "deviceId" | "userProfileId">,
  thread: string,
): void {
  const entry = delivered.get(registration.deviceId) ?? {
    userProfileId: registration.userProfileId,
    threads: new Set<string>(),
  };
  entry.userProfileId = registration.userProfileId;
  entry.threads.delete(thread);
  entry.threads.add(thread);
  for (const oldest of entry.threads) {
    if (entry.threads.size <= DELIVERED_THREADS_PER_DEVICE) {
      break;
    }
    entry.threads.delete(oldest);
  }
  delivered.set(registration.deviceId, entry);
}

/** The threads a device holds delivered alerts in, oldest first. */
export function readNativeDeliveredThreads(deviceId: string): string[] {
  return [...(delivered.get(deviceId)?.threads ?? [])];
}

/** Test seam: forget every delivered thread. */
export function resetNativeDeliveredThreadsForTest(): void {
  delivered.clear();
}

/**
 * True when the device belongs to the person viewing on `viewer`: the same device, or the same
 * user profile. A Gateway without user profiles has one operator, so two devices without a
 * profile belong to the same person.
 */
function belongsToViewer(
  deviceId: string,
  userProfileId: string | null,
  viewer: Pick<GatewayClient, "connect" | "authenticatedUserProfile">,
): boolean {
  if (deviceId === normalizeOptionalString(viewer.connect.device?.id)) {
    return true;
  }
  const viewerProfileId = normalizeOptionalString(viewer.authenticatedUserProfile?.profileId);
  return userProfileId === (viewerProfileId ?? null);
}

/**
 * Sends a clear notice for `sessionKey`'s thread to each of the viewer's phones that holds an
 * alert in it. Resolves with the number of phones the relay accepted a clear for.
 */
export async function clearViewedSessionNotices(params: {
  viewer: Pick<GatewayClient, "connect" | "authenticatedUserProfile">;
  sessionKey: string;
  getRuntimeConfig: () => OpenClawConfig;
  baseDir?: string;
  fetchImpl?: NativePushRelayFetch;
}): Promise<number> {
  const thread = params.sessionKey;
  // Taken synchronously, so the repeated reports of a page that stays on the session clear once.
  const devices = new Set<string>();
  for (const [deviceId, entry] of delivered) {
    if (
      entry.threads.has(thread) &&
      belongsToViewer(deviceId, entry.userProfileId, params.viewer)
    ) {
      entry.threads.delete(thread);
      devices.add(deviceId);
    }
  }
  if (devices.size === 0) {
    return 0;
  }
  try {
    const relayUrl = resolveNativePushRelayUrl(params.getRuntimeConfig());
    if (!relayUrl) {
      return 0;
    }
    const registrations = (await listNativePushRegistrations(params.baseDir)).filter(
      (registration) => devices.has(registration.deviceId),
    );
    const sends = registrations.map(async (registration) => {
      const startedAtMs = Date.now();
      const fields = {
        platform: registration.platform,
        device: registration.deviceId.slice(0, 12),
      };
      if (!registration.accepts?.includes("clear")) {
        log.info("native push clear", {
          decision: "skipped",
          reason: "clear-unsupported",
          ...fields,
        });
        recordNotificationDecision({
          transport: "native",
          category: NATIVE_CLEAR_CATEGORY,
          outcome: "skipped",
          reason: "clear-unsupported",
          startedAtMs,
        });
        return 0;
      }
      const sendStartedAtMs = Date.now();
      const outcome = await sendNativePushThroughRelay({
        registration,
        sealed: sealNativePushNotice(registration.key, nativePushClearNotice(thread)),
        kind: "clear",
        ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
      });
      const sendDurationMs = Date.now() - sendStartedAtMs;
      const sent = outcome.result === "sent";
      const reason = sent ? undefined : outcome.result === "gone" ? "relay-gone" : "relay-error";
      // A clear that did not arrive leaves a stale notification: worth knowing, but no alert is lost.
      log[sent ? "info" : "warn"]("native push clear", {
        decision: sent ? "sent" : "failed",
        ...(reason ? { reason } : {}),
        ...fields,
        sendDurationMs,
        ...(outcome.status !== undefined && !sent ? { status: outcome.status } : {}),
      });
      recordNotificationDecision({
        transport: "native",
        category: NATIVE_CLEAR_CATEGORY,
        outcome: sent ? "sent" : "failed",
        ...(reason ? { reason } : {}),
        startedAtMs,
        sendDurationMs,
      });
      return sent ? 1 : 0;
    });
    return (await Promise.all(sends)).reduce<number>((total, count) => total + count, 0);
  } catch (error) {
    log.warn("native push clear could not complete", { error: formatErrorMessage(error) });
    return 0;
  }
}
