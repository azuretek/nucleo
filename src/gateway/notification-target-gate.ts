// The per-recipient attention decision every notification destination shares: the
// recipient's own settings, then the producer's visibility rule, then their session scope.
import {
  isWebPushQuietHours,
  webPushAgentAllowed,
  webPushCategoryEnabled,
} from "../infra/push-web-preferences.js";
import {
  canNotificationRecipientReceive,
  isNotificationSessionInScope,
  type NotificationAuthoritySnapshot,
} from "./notification-authority.js";
import type { NotificationIntent } from "./notification-intent.js";
import type { GatewayClient } from "./server-methods/types.js";
import type { SessionRowProjection } from "./session-row-projection.js";

type NotificationTargetPreferences = Parameters<typeof webPushCategoryEnabled>[0];

/** Why a recipient's own settings, the producer's rule or the session scope stop an alert. */
export type NotificationTargetSkipReason =
  | "category-off"
  | "quiet-hours"
  | "agent-filtered"
  | "not-visible"
  | "out-of-scope";

/** The first of the recipient's own settings that stops the intent, or undefined. */
export function notificationPreferencesSkipReason(
  preferences: NotificationTargetPreferences,
  intent: Pick<NotificationIntent, "category" | "accountWide" | "agentId">,
): NotificationTargetSkipReason | undefined {
  if (!webPushCategoryEnabled(preferences, intent.category)) {
    return "category-off";
  }
  if (isWebPushQuietHours(preferences)) {
    return "quiet-hours";
  }
  if (intent.accountWide !== true && !webPushAgentAllowed(preferences, intent.agentId)) {
    return "agent-filtered";
  }
  return undefined;
}

/** Category on, outside quiet hours, and the agent filter admits the intent's agent. */
export function notificationPreferencesAllow(
  preferences: NotificationTargetPreferences,
  intent: Pick<NotificationIntent, "category" | "accountWide" | "agentId">,
): boolean {
  return notificationPreferencesSkipReason(preferences, intent) === undefined;
}

/**
 * Every gate one recipient passes before any transport sends to it. `client` carries the
 * recipient's current authority, resolved with the intent's required scopes.
 */
export function canNotificationTargetReceive(
  params: Parameters<typeof notificationTargetSkipReason>[0],
): boolean {
  return notificationTargetSkipReason(params) === undefined;
}

/** The first gate that stops one recipient, in the order every transport checks them. */
export function notificationTargetSkipReason(params: {
  intent: NotificationIntent;
  snapshot: NotificationAuthoritySnapshot;
  client: GatewayClient;
  /** The recipient's current profile; a recipient without one is involved in nothing. */
  profileId: string | null;
  preferences: NotificationTargetPreferences;
  readProjection: () => Pick<SessionRowProjection, "readCapabilityEntry"> | undefined;
  readProfileId: (id: string) => string | undefined;
}): NotificationTargetSkipReason | undefined {
  const { intent, snapshot, preferences } = params;
  const preferenceReason = notificationPreferencesSkipReason(preferences, intent);
  if (preferenceReason) {
    return preferenceReason;
  }
  if (!canNotificationRecipientReceive(intent, snapshot, params.client)) {
    return "not-visible";
  }
  const inScope = isNotificationSessionInScope({
    intent,
    snapshot,
    profileId: params.profileId,
    scope: preferences.sessionScope,
    readProjection: params.readProjection,
    readProfileId: params.readProfileId,
  });
  return inScope ? undefined : "out-of-scope";
}
