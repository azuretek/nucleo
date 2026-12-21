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

/** Category on, outside quiet hours, and the agent filter admits the intent's agent. */
export function notificationPreferencesAllow(
  preferences: NotificationTargetPreferences,
  intent: Pick<NotificationIntent, "category" | "accountWide" | "agentId">,
): boolean {
  return (
    webPushCategoryEnabled(preferences, intent.category) &&
    !isWebPushQuietHours(preferences) &&
    (intent.accountWide === true || webPushAgentAllowed(preferences, intent.agentId))
  );
}

/**
 * Every gate one recipient passes before any transport sends to it. `client` carries the
 * recipient's current authority, resolved with the intent's required scopes.
 */
export function canNotificationTargetReceive(params: {
  intent: NotificationIntent;
  snapshot: NotificationAuthoritySnapshot;
  client: GatewayClient;
  /** The recipient's current profile; a recipient without one is involved in nothing. */
  profileId: string | null;
  preferences: NotificationTargetPreferences;
  readProjection: () => Pick<SessionRowProjection, "readCapabilityEntry"> | undefined;
  readProfileId: (id: string) => string | undefined;
}): boolean {
  const { intent, snapshot, preferences } = params;
  return (
    notificationPreferencesAllow(preferences, intent) &&
    canNotificationRecipientReceive(intent, snapshot, params.client) &&
    isNotificationSessionInScope({
      intent,
      snapshot,
      profileId: params.profileId,
      scope: preferences.sessionScope,
      readProjection: params.readProjection,
      readProfileId: params.readProfileId,
    })
  );
}
