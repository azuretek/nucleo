import { isRecord } from "@openclaw/normalization-core/record-coerce";

export const NOTIFICATION_DELIVERY_PREFERENCES_KEY = "notifications.delivery.v1";

export type NotificationSendTo = "every-device" | "device-in-use";
export type NotificationClearWhenViewed = "phones" | "every-device";

export type NotificationDeliveryPreferences = {
  sendTo: NotificationSendTo;
  clearWhenViewed: NotificationClearWhenViewed;
};

export function normalizeNotificationDeliveryPreferences(
  value: unknown,
): NotificationDeliveryPreferences {
  const source = isRecord(value) ? value : {};
  return {
    sendTo: source.sendTo === "device-in-use" ? "device-in-use" : "every-device",
    clearWhenViewed: source.clearWhenViewed === "every-device" ? "every-device" : "phones",
  };
}
