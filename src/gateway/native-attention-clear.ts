// Clears a session's delivered native alerts once that session is viewed (rule 5 in
// src/shared/attention-rules.ts). The withdrawal owner (attention-withdraw.ts) names the viewer's
// phones that hold an alert in that thread, from the delivery records it keeps in the state
// database, and each is sent a sealed clear notice. Only a shell whose registration accepts
// `clear` is sent one: an older shell cannot open a notice without a title and would show the
// relay's placeholder alert instead. Each clear logs one decision line, as an alert does.
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  listNativePushRegistrations,
  nativePushClearNotice,
  resolveNativePushRelayUrl,
  sealNativePushNotice,
  sendNativePushThroughRelay,
  type NativePushRelayFetch,
} from "../infra/push-native.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { recordNotificationDecision } from "./notification-decision-telemetry.js";

const log = createSubsystemLogger("gateway/native-push");
/** The decision category a clear is counted under; an alert's is its own category. */
export const NATIVE_CLEAR_CATEGORY = "clear";

export async function sendNativeClearNotices(params: {
  deviceIds: readonly string[];
  thread: string;
  getRuntimeConfig: () => OpenClawConfig;
  baseDir?: string;
  fetchImpl?: NativePushRelayFetch;
}): Promise<number> {
  if (params.deviceIds.length === 0) {
    return 0;
  }
  const devices = new Set(params.deviceIds);
  const { thread } = params;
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
