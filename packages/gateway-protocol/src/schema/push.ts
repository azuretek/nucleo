import type { Static } from "typebox";
import { Type } from "typebox";
import type { SchemaContract } from "../schema-contract.js";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";

/**
 * Push-notification protocol schemas.
 *
 * APNS test schemas exercise native push routing; Web Push schemas describe the
 * browser subscription lifecycle exposed by the gateway.
 */
const ApnsEnvironmentSchema = Type.String({ enum: ["sandbox", "production"] });

export const PushTestParamsSchema = closedObject({
  nodeId: NonEmptyString,
  title: Type.Optional(Type.String()),
  body: Type.Optional(Type.String()),
  environment: Type.Optional(ApnsEnvironmentSchema),
});

export const PushTestResultSchema = closedObject({
  ok: Type.Boolean(),
  status: Type.Integer(),
  apnsId: Type.Optional(Type.String()),
  reason: Type.Optional(Type.String()),
  tokenSuffix: Type.String(),
  topic: Type.String(),
  environment: ApnsEnvironmentSchema,
  transport: Type.String({ enum: ["direct", "relay"] }),
});

const WebPushKeysSchema = closedObject({
  p256dh: Type.String({ minLength: 1, maxLength: 512 }),
  auth: Type.String({ minLength: 1, maxLength: 512 }),
});

export const WebPushNotificationCategorySchema = Type.String({
  enum: [
    "approval-requested",
    "agent-finished",
    "agent-question",
    "human-mentioned",
    "scheduled-task-failed",
    "automation-result",
    "account-security",
  ],
});

export const WebPushDetailLevelSchema = Type.String({
  enum: ["private", "identified", "detailed"],
});

/** Which sessions' agent-finished and question notifications reach a person. */
export const NotificationSessionScopeSchema = Type.String({
  enum: ["involving-me", "all"],
});

const WebPushCategoryPreferencesSchema = closedObject({
  approvalRequested: Type.Boolean(),
  agentFinished: Type.Boolean(),
  agentQuestion: Type.Boolean(),
  humanMentioned: Type.Optional(Type.Boolean()),
  scheduledTaskFailed: Type.Boolean(),
  automationResult: Type.Optional(Type.Boolean()),
  accountSecurity: Type.Optional(Type.Boolean()),
});

const WebPushQuietHoursSchema = closedObject({
  enabled: Type.Boolean(),
  startMinute: Type.Integer({ minimum: 0, maximum: 1439 }),
  endMinute: Type.Integer({ minimum: 0, maximum: 1439 }),
  timeZone: Type.String({ minLength: 1, maxLength: 128 }),
});

export const WebPushNotificationPreferencesSchema = closedObject({
  categories: WebPushCategoryPreferencesSchema,
  detailLevel: WebPushDetailLevelSchema,
  sessionScope: Type.Optional(NotificationSessionScopeSchema),
  quietHours: WebPushQuietHoursSchema,
  agentIds: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 128 }),
});

export const WebPushDevicePreferencesSchema = closedObject({
  enabled: Type.Boolean(),
  label: Type.String({ maxLength: 80 }),
  categories: Type.Optional(
    closedObject({
      approvalRequested: Type.Optional(Type.Boolean()),
      agentFinished: Type.Optional(Type.Boolean()),
      agentQuestion: Type.Optional(Type.Boolean()),
      humanMentioned: Type.Optional(Type.Boolean()),
      scheduledTaskFailed: Type.Optional(Type.Boolean()),
      automationResult: Type.Optional(Type.Boolean()),
      accountSecurity: Type.Optional(Type.Boolean()),
    }),
  ),
  detailLevel: Type.Optional(WebPushDetailLevelSchema),
  sessionScope: Type.Optional(NotificationSessionScopeSchema),
  quietHours: Type.Optional(WebPushQuietHoursSchema),
  agentIds: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 128 }),
  ),
});

export const WebPushVapidPublicKeyParamsSchema = closedObject({});

export const WebPushSubscribeParamsSchema = closedObject({
  endpoint: Type.String({ minLength: 1, maxLength: 2048, pattern: "^https://" }),
  keys: WebPushKeysSchema,
});

export const WebPushUnsubscribeParamsSchema = closedObject({
  endpoint: Type.String({ minLength: 1, maxLength: 2048, pattern: "^https://" }),
});

/** Request payload for sending a test Web Push notification to current subscriptions. */
export const WebPushTestParamsSchema = closedObject({
  title: Type.Optional(Type.String()),
  body: Type.Optional(Type.String()),
});

/** Without an endpoint, the requesting paired device's own preferences (no push subscription). */
export const WebPushPreferencesGetParamsSchema = closedObject({
  endpoint: Type.Optional(Type.String({ minLength: 1, maxLength: 2048, pattern: "^https://" })),
});

const WebPushPreferencesEndpointSchema = Type.String({
  minLength: 1,
  maxLength: 2048,
  pattern: "^https://",
});

export const WebPushPreferencesSetParamsSchema = Type.Union([
  closedObject({
    endpoint: Type.Optional(WebPushPreferencesEndpointSchema),
    scope: Type.Literal("user"),
    preferences: WebPushNotificationPreferencesSchema,
  }),
  closedObject({
    endpoint: Type.Optional(WebPushPreferencesEndpointSchema),
    scope: Type.Literal("device"),
    preferences: WebPushDevicePreferencesSchema,
  }),
]);

/** The app a native push registration came from, as that app names itself. */
export const PushNativeClientSchema = closedObject({
  id: Type.String({ minLength: 1, maxLength: 64 }),
  product: Type.String({ minLength: 1, maxLength: 64 }),
  version: Type.String({ minLength: 1, maxLength: 64 }),
});

/**
 * A native shell's push registration for its own paired device: the token its push service gave it,
 * the platform, and a 32-byte key (base64url) the Gateway seals that device's alerts with.
 */
export const PushNativeRegisterParamsSchema = closedObject({
  token: Type.String({ minLength: 1, maxLength: 4096, pattern: "^[A-Za-z0-9_:.-]+$" }),
  platform: Type.String({ enum: ["ios", "android"] }),
  key: Type.String({ minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]+$" }),
  /**
   * Notices beyond an alert this shell handles. `clear` asks for a sealed notice that removes a
   * session's delivered notifications once that session is viewed; a shell that names nothing
   * is sent alerts only.
   */
  accepts: Type.Optional(Type.Array(Type.String({ enum: ["clear"] }), { maxItems: 8 })),
  /**
   * The app that registered, as it names itself: its client id, its product name and its version.
   * It is kept with the registration so the Devices list can say which app and version a device
   * runs; a shell that names none shows no client there.
   */
  client: Type.Optional(PushNativeClientSchema),
});

/** Removes the requesting paired device's native push registration. */
export const PushNativeUnregisterParamsSchema = closedObject({});

/**
 * A page's report, on its own connection, of whether it is in front. A visible report counts for
 * a short while and is repeated while the page stays visible; a hidden one, or none for that
 * while, lets attention alerts reach the device. A page may also say which session it shows
 * (null for none) and whether that session's latest message is in view, which decides per
 * session whether an alert notifies, shows as an in-app banner or stays quiet; a page that says
 * neither is treated as before.
 */
export const PushPresenceSetParamsSchema = closedObject({
  visible: Type.Boolean(),
  sessionKey: Type.Optional(
    Type.Union([Type.String({ minLength: 1, maxLength: 512 }), Type.Null()]),
  ),
  atLatest: Type.Optional(Type.Boolean()),
});

/**
 * Asks for the notifications withdrawn from the calling person's calling device after `cursor`,
 * oldest first. An omitted or empty cursor reads from the start of what is retained, seven days.
 * A page holds at most 500; `complete: false` means ask again with the returned cursor, which is
 * opaque to clients.
 */
export const AttentionWithdrawalsSinceParamsSchema = closedObject({
  cursor: Type.Optional(Type.String({ maxLength: 32 })),
});

export const AttentionWithdrawalsSinceResultSchema = closedObject({
  withdrawals: Type.Array(
    closedObject({
      thread: Type.String({ minLength: 1, maxLength: 512 }),
      tags: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { maxItems: 16 }),
      at: Type.Integer({ minimum: 0 }),
    }),
    { maxItems: 500 },
  ),
  cursor: Type.String({ maxLength: 32 }),
  complete: Type.Boolean(),
});

export type AttentionWithdrawalsSinceParams = Static<typeof AttentionWithdrawalsSinceParamsSchema>;
export type AttentionWithdrawalsSinceResult = Static<typeof AttentionWithdrawalsSinceResultSchema>;
export type PushNativeRegisterParams = Static<typeof PushNativeRegisterParamsSchema>;
export type PushNativeUnregisterParams = Static<typeof PushNativeUnregisterParamsSchema>;
export type PushPresenceSetParams = Static<typeof PushPresenceSetParamsSchema>;
export type WebPushVapidPublicKeyParams = Record<string, never>;
/** Browser PushSubscription subset persisted by the gateway. */
export type WebPushSubscribeParams = Static<typeof WebPushSubscribeParamsSchema>;
export type WebPushUnsubscribeParams = Static<typeof WebPushUnsubscribeParamsSchema>;
export type WebPushTestParams = SchemaContract<Static<typeof WebPushTestParamsSchema>>;
export type WebPushNotificationCategory = Static<typeof WebPushNotificationCategorySchema>;
export type WebPushDetailLevel = Static<typeof WebPushDetailLevelSchema>;
export type WebPushNotificationPreferences = Static<typeof WebPushNotificationPreferencesSchema>;
export type NotificationSessionScope = Static<typeof NotificationSessionScopeSchema>;
export type WebPushDevicePreferences = Static<typeof WebPushDevicePreferencesSchema>;
export type WebPushPreferencesGetParams = Static<typeof WebPushPreferencesGetParamsSchema>;
export type WebPushPreferencesSetParams = Static<typeof WebPushPreferencesSetParamsSchema>;

// Wire types derive directly from local schema consts so public d.ts graphs never
// pull in the ProtocolSchemas registry.
export type PushTestParams = Static<typeof PushTestParamsSchema>;
export type PushTestResult = Static<typeof PushTestResultSchema>;
