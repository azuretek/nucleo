import { normalizeOptionalString } from "@openclaw/normalization-core";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import {
  NOTIFICATION_DELIVERY_PREFERENCES_KEY,
  normalizeNotificationDeliveryPreferences,
} from "../infra/notification-delivery-preferences.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getUserPreferenceValues } from "../state/user-preferences.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { attentionVisibleSinceMs, isConnectionPresent } from "./attention-presence.js";
import type { GatewayClient } from "./server-methods/client-types.js";

export const NOT_DEVICE_IN_USE = "not-active-device";
const log = createSubsystemLogger("gateway/notifications");

export type DeviceInUseGate = (target: {
  deviceId: string;
  profileId: string | null | undefined;
}) => typeof NOT_DEVICE_IN_USE | undefined;

type InUseClient = Pick<
  GatewayClient,
  | "connId"
  | "invalidated"
  | "connect"
  | "attentionPresence"
  | "lastInboundFrameAt"
  | "authenticatedUserProfile"
>;

type InUse = { reference: string; deviceId: string; sinceMs: number };

function inUse(client: InUseClient, nowMs: number): InUse | undefined {
  const reference = normalizeOptionalString(client.authenticatedUserProfile?.profileId);
  const deviceId = normalizeOptionalString(client.connect.device?.id);
  const report = client.attentionPresence;
  if (!reference || !deviceId || !report?.visible || !isConnectionPresent(client, nowMs)) {
    return undefined;
  }
  return { reference, deviceId, sinceMs: attentionVisibleSinceMs(client) ?? report.atMs };
}

export async function prepareDeviceInUseGate(
  clients: Iterable<InUseClient> | undefined,
  nowMs = Date.now(),
): Promise<DeviceInUseGate> {
  try {
    return await readDeviceInUseGate(clients, nowMs);
  } catch (error) {
    log.warn("device in use could not be read; notifying every device", {
      error: formatErrorMessage(error),
    });
    return () => undefined;
  }
}

async function readDeviceInUseGate(
  clients: Iterable<InUseClient> | undefined,
  nowMs: number,
): Promise<DeviceInUseGate> {
  const pages = [...(clients ?? [])].flatMap((client) => inUse(client, nowMs) ?? []);
  if (pages.length === 0) {
    return () => undefined;
  }
  const chosen = new Map<string, InUse>();
  const catalog = await prepareUserProfileCatalog();
  try {
    for (const page of pages) {
      let profileId: string | undefined;
      try {
        profileId = catalog.readCurrentIdentity(page.reference)?.profileId;
      } catch {
        profileId = undefined;
      }
      const current = profileId ? chosen.get(profileId) : undefined;
      if (
        profileId &&
        (!current ||
          page.sinceMs > current.sinceMs ||
          (page.sinceMs === current.sinceMs && page.deviceId < current.deviceId))
      ) {
        chosen.set(profileId, page);
      }
    }
  } finally {
    catalog.release();
  }
  const { values } = await getUserPreferenceValues(
    [...chosen.keys()],
    NOTIFICATION_DELIVERY_PREFERENCES_KEY,
  );
  const devices = new Map<string, string>();
  for (const [profileId, page] of chosen) {
    if (
      normalizeNotificationDeliveryPreferences(values.get(profileId)).sendTo === "device-in-use"
    ) {
      devices.set(profileId, page.deviceId);
    }
  }
  return ({ deviceId, profileId }) => {
    const device = profileId ? devices.get(profileId) : undefined;
    return device && device !== deviceId ? NOT_DEVICE_IN_USE : undefined;
  };
}
