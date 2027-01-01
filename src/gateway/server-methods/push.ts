import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  validateAttentionWithdrawalsSinceParams,
  validatePushNativeRegisterParams,
  validatePushNativeUnregisterParams,
  validatePushPresenceSetParams,
  validatePushTestParams,
  validateWebPushSubscribeParams,
  validateWebPushPreferencesGetParams,
  validateWebPushPreferencesSetParams,
  validateWebPushTestParams,
  validateWebPushUnsubscribeParams,
  validateWebPushVapidPublicKeyParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  clearApnsRegistrationIfCurrent,
  loadApnsRegistration,
  normalizeApnsEnvironment,
  sendApnsAlert,
  shouldClearStoredApnsRegistration,
} from "../../infra/push-apns.js";
import {
  NATIVE_PUSH_NOTICE_KINDS,
  deleteNativePushRegistration,
  isNativePushKey,
  isNativePushPlatform,
  isNativePushToken,
  loadNativePushRegistration,
  registerNativePushWithRelay,
  resolveNativePushRelayUrl,
  upsertNativePushRegistration,
} from "../../infra/push-native.js";
import {
  WEB_PUSH_USER_PREFERENCES_KEY,
  localNotificationDevicePreferencesKey,
  normalizeWebPushDevicePreferences,
  normalizeWebPushNotificationPreferences,
  resolveEffectiveWebPushPreferences,
} from "../../infra/push-web-preferences.js";
import type {
  WebPushMutationGuard,
  WebPushMutationProfileFacts,
} from "../../infra/push-web-store.records.js";
import {
  WebPushSubscriptionBindingError,
  clearBoundWebPushSubscription,
  withBoundWebPushSubscriptionByEndpoint,
  registerWebPushSubscription,
  resolveVapidKeys,
  setWebPushSubscriptionPreferences,
  type BoundWebPushSubscription,
} from "../../infra/push-web.js";
import { prepareUserProfileSelectionAuthority } from "../../state/user-channel-identity-operations.js";
import {
  getCanonicalUserPreferences,
  setCanonicalUserPreferences,
} from "../../state/user-preferences.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { recordAttentionPresence } from "../attention-presence.js";
import {
  ATTENTION_WITHDRAW_EVENT,
  readAttentionWithdrawalsSince,
  withdrawViewedThread,
} from "../attention-withdraw.js";
import { prepareDeviceTokenBindingLookup } from "../openclaw-id/device-token-binding.js";
import { openClawIdGrantPrincipalSchema } from "../openclaw-id/tunnel-principal-schema.js";
import { isOpenClawIdTunnelPrincipalCurrent } from "../openclaw-id/tunnel-principal.js";
import { isNamedOperatorRoleEnforcementEnabled } from "../operator-role-enforcement.js";
import { sendWebPushTest } from "../web-push-authority.js";
import { resolveNodePushTransport } from "./node-push-transport.js";
import { respondError, respondUnavailableOnThrow } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type {
  GatewayClient,
  GatewayRequestHandlers,
  GatewayRequestHandlerOptions,
} from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

type PushRequestOptions = Omit<GatewayRequestHandlerOptions, "context"> & {
  context: Pick<
    GatewayRequestHandlerOptions["context"],
    "getRuntimeConfig" | "getClientConnIds" | "broadcastToConnIds"
  >;
};

function respondWebPushForbidden(respond: PushRequestOptions["respond"], message: string) {
  respondError(respond, ErrorCodes.FORBIDDEN, message);
}

function hasValidWebPushQuietHoursTimeZone(preferences: {
  quietHours?: { timeZone: string };
}): boolean {
  const timeZone = preferences.quietHours?.timeZone;
  if (!timeZone) {
    return true;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
}

function createWebPushRequestGuard(options: PushRequestOptions) {
  const { client } = options;
  const authority = readGatewayRequestMutationAuthority(options);
  const profileReference = client?.authenticatedUserProfile?.profileId;
  const assertCurrent = (expectedProfile: string | undefined) => {
    if (authority.family === "worker") {
      authority.assertWorkerCurrent();
    } else {
      authority.assertCurrent();
    }
    if (client?.authenticatedUserProfile?.profileId !== expectedProfile) {
      throw new Error("Web Push requester profile changed");
    }
  };
  return {
    authority,
    assertCurrent: () => assertCurrent(profileReference),
    prepareMutation: (): WebPushMutationGuard => {
      const currentReference = client?.authenticatedUserProfile?.profileId;
      return {
        family: "worker",
        profiles: { original: profileReference ?? null, current: currentReference ?? null },
        assertCurrent: () => assertCurrent(currentReference),
        assertProfiles: (facts: WebPushMutationProfileFacts) => {
          authority.expectedProfileBinding?.assertMatchesResolvedProfile(
            facts.profileId ?? undefined,
          );
          if (!facts.bindingCurrent) {
            throw new Error("Web Push requester profile changed");
          }
        },
      };
    },
  };
}

type AuthorizedWebPushSubscription = {
  subscription: BoundWebPushSubscription;
  assertCurrent: () => string | undefined;
  deferMutation: (
    write: (target: Parameters<typeof clearBoundWebPushSubscription>[0]) => Promise<boolean>,
    response: (changed: boolean) => unknown,
  ) => { start: () => Promise<void> };
};

function withAuthorizedWebPushSubscription<T>(
  endpoint: string,
  options: PushRequestOptions,
  prepare: (
    authorized: AuthorizedWebPushSubscription,
  ) => { start: () => T } | undefined | Promise<{ start: () => T } | undefined>,
) {
  const { client, respond } = options;
  const requester = createWebPushRequestGuard(options);
  const deviceId = normalizeOptionalString(client?.connect.device?.id);
  const profileReference = client?.authenticatedUserProfile?.profileId;
  const assertRequesterCurrent = requester.assertCurrent;
  return withBoundWebPushSubscriptionByEndpoint({ endpoint }, async (subscription) => {
    if (!deviceId || !subscription || subscription.deviceId !== deviceId) {
      respondWebPushForbidden(respond, "subscription is not bound to this device");
      return undefined;
    }
    assertRequesterCurrent();
    const profile = profileReference
      ? await prepareUserProfileSelectionAuthority(profileReference)
      : undefined;
    assertRequesterCurrent();
    const owner =
      subscription.userProfileId === profileReference
        ? profile
        : subscription.userProfileId
          ? await prepareUserProfileSelectionAuthority(subscription.userProfileId)
          : undefined;
    assertRequesterCurrent();
    const currentProfileId = profile?.profileId;
    const subscriptionProfileId = owner?.profileId;
    if (
      (subscription.userProfileId && !subscriptionProfileId) ||
      (client?.authenticatedUserProfile?.profileId && !currentProfileId) ||
      (subscriptionProfileId ?? null) !== (currentProfileId ?? null)
    ) {
      respondWebPushForbidden(respond, "subscription is not bound to this user");
      return undefined;
    }
    const assertCurrent = () => {
      assertRequesterCurrent();
      if ((profile && !profile.isCurrent()) || (owner && !owner.isCurrent())) {
        throw new Error("Web Push subscription owner changed");
      }
      requester.authority.expectedProfileBinding?.assertMatchesResolvedProfile(currentProfileId);
      return currentProfileId;
    };
    assertCurrent();
    return prepare({
      subscription,
      assertCurrent,
      deferMutation: (write, response) => ({
        start: () => {
          const guard = requester.prepareMutation();
          return write({
            endpoint,
            expectedDeviceId: subscription.deviceId,
            expectedUserProfileId: subscription.userProfileId,
            guard,
          }).then((changed) => {
            if (!changed) {
              respondWebPushForbidden(respond, "subscription binding changed");
              return;
            }
            respond(true, response(changed), undefined);
          });
        },
      }),
    });
  });
}

/** Saves a profile's account defaults and tells that profile's open connections. */
async function saveUserNotificationDefaults(params: {
  options: PushRequestOptions;
  currentProfileId: string;
  assertCurrent: () => unknown;
  preferences: unknown;
}): Promise<void> {
  const { respond, context } = params.options;
  const { currentProfileId, assertCurrent } = params;
  const preferences = normalizeWebPushNotificationPreferences(params.preferences);
  const recipients = await prepareUserProfileCatalog();
  try {
    assertCurrent();
    const result = await setCanonicalUserPreferences(
      currentProfileId,
      { [WEB_PUSH_USER_PREFERENCES_KEY]: preferences },
      { assertCurrent },
    );
    assertCurrent();
    if (!result?.ok) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "could not save notification preferences");
      return;
    }
    respond(true, { scope: "user", preferences }, undefined);
    const connIds = context.getClientConnIds?.((connectedClient) => {
      const connectedProfileId = connectedClient.authenticatedUserProfile?.profileId;
      return Boolean(
        connectedProfileId &&
        recipients.readCurrentIdentity(connectedProfileId)?.profileId === currentProfileId,
      );
    });
    if (connIds?.size) {
      context.broadcastToConnIds(
        "users.prefs.changed",
        { profileId: currentProfileId, keys: [WEB_PUSH_USER_PREFERENCES_KEY] },
        connIds,
      );
    }
  } finally {
    recipients.release();
  }
}

/**
 * The requesting paired device as a notification target without a push subscription, such as
 * a desktop shell. Its overrides live with its profile's preferences, one key per device.
 */
async function prepareLocalNotificationTarget(options: PushRequestOptions) {
  const { client, respond } = options;
  const deviceId = normalizeOptionalString(client?.connect.device?.id);
  if (!deviceId) {
    respondWebPushForbidden(respond, "notification preferences require a paired device");
    return undefined;
  }
  const requester = createWebPushRequestGuard(options);
  const profileReference = client?.authenticatedUserProfile?.profileId;
  const profile = profileReference
    ? await prepareUserProfileSelectionAuthority(profileReference)
    : undefined;
  requester.assertCurrent();
  if (profileReference && !profile?.profileId) {
    respondWebPushForbidden(respond, "requester profile is not current");
    return undefined;
  }
  const assertCurrent = () => {
    requester.assertCurrent();
    if (profile && !profile.isCurrent()) {
      throw new Error("Web Push requester profile changed");
    }
    requester.authority.expectedProfileBinding?.assertMatchesResolvedProfile(profile?.profileId);
    return profile?.profileId;
  };
  return { deviceKey: localNotificationDevicePreferencesKey(deviceId), assertCurrent };
}

async function readLocalNotificationPreferences(options: PushRequestOptions): Promise<void> {
  const target = await prepareLocalNotificationTarget(options);
  if (!target) {
    return;
  }
  const currentProfileId = target.assertCurrent();
  const stored = currentProfileId
    ? await getCanonicalUserPreferences(currentProfileId, [
        WEB_PUSH_USER_PREFERENCES_KEY,
        target.deviceKey,
      ])
    : undefined;
  target.assertCurrent();
  if (currentProfileId && stored?.profileId !== currentProfileId) {
    throw new Error("Web Push requester profile changed");
  }
  const user = normalizeWebPushNotificationPreferences(
    stored?.entries[WEB_PUSH_USER_PREFERENCES_KEY],
  );
  const device = normalizeWebPushDevicePreferences(stored?.entries[target.deviceKey]);
  options.respond(
    true,
    {
      durableIdentity: Boolean(currentProfileId),
      user,
      device,
      effective: resolveEffectiveWebPushPreferences({ user, device }),
    },
    undefined,
  );
}

async function writeLocalNotificationPreferences(
  options: PushRequestOptions & {
    params: { scope: "user" | "device"; preferences: unknown };
  },
): Promise<void> {
  const { params, respond } = options;
  const target = await prepareLocalNotificationTarget(options);
  if (!target) {
    return;
  }
  const currentProfileId = target.assertCurrent();
  if (!currentProfileId) {
    respondError(
      respond,
      ErrorCodes.INVALID_REQUEST,
      "notification preferences without a push subscription require a durable authenticated profile",
    );
    return;
  }
  if (params.scope === "user") {
    await saveUserNotificationDefaults({
      options,
      currentProfileId,
      assertCurrent: target.assertCurrent,
      preferences: params.preferences,
    });
    return;
  }
  const preferences = normalizeWebPushDevicePreferences(params.preferences);
  const result = await setCanonicalUserPreferences(
    currentProfileId,
    { [target.deviceKey]: preferences },
    { assertCurrent: target.assertCurrent },
  );
  target.assertCurrent();
  if (!result?.ok) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, "could not save notification preferences");
    return;
  }
  respond(true, { scope: "device", preferences }, undefined);
}

export const pushHandlers = {
  "push.test": defineValidatedGatewayHandler(
    "push.test",
    validatePushTestParams,
    async ({ params, respond, context }) => {
      const nodeId = normalizeOptionalString(params.nodeId) ?? "";
      if (!nodeId) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "nodeId required");
        return;
      }

      const title = normalizeOptionalString(params.title) ?? "OpenClaw";
      const body = normalizeOptionalString(params.body) ?? `Push test for node ${nodeId}`;

      await respondUnavailableOnThrow(respond, async () => {
        const registration = await loadApnsRegistration(nodeId);
        if (!registration) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            `node ${nodeId} has no APNs registration (connect iOS node first)`,
          );
          return;
        }

        const overrideEnvironment = normalizeApnsEnvironment(params.environment);
        const transport = await resolveNodePushTransport(
          registration.transport === "direct"
            ? { ...registration, environment: overrideEnvironment ?? registration.environment }
            : registration,
          registration.transport === "relay" ? context.getRuntimeConfig() : undefined,
        );
        if (!transport.ok) {
          respondError(respond, ErrorCodes.INVALID_REQUEST, transport.error);
          return;
        }
        const result = await sendApnsAlert({ ...transport.transport, nodeId, title, body });
        if (
          shouldClearStoredApnsRegistration({
            registration,
            result,
            overrideEnvironment,
          })
        ) {
          await clearApnsRegistrationIfCurrent({
            nodeId,
            registration,
          });
        }
        respond(true, result, undefined);
      });
    },
  ),

  // A native shell's push registration for its own paired device (gateway.push.native).
  // One registration per device; registering again replaces it.
  "push.native.register": defineValidatedGatewayHandler(
    "push.native.register",
    validatePushNativeRegisterParams,
    async (options) => {
      const { params, respond, client, context } = options;
      const deviceId = normalizeOptionalString(client?.connect.device?.id);
      if (!deviceId) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "native push requires a paired device");
        return;
      }
      const userProfileId = normalizeOptionalString(client?.authenticatedUserProfile?.profileId);
      const cfg = context.getRuntimeConfig();
      if (isNamedOperatorRoleEnforcementEnabled(cfg) && !userProfileId) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "native push requires an authenticated user profile when Gateway roles are enabled",
        );
        return;
      }
      if (
        !isNativePushToken(params.token) ||
        !isNativePushKey(params.key) ||
        !isNativePushPlatform(params.platform)
      ) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "invalid native push registration");
        return;
      }
      const relayUrl = resolveNativePushRelayUrl(cfg);
      if (!relayUrl) {
        respondError(
          respond,
          ErrorCodes.UNAVAILABLE,
          "native push is switched off on this Gateway",
        );
        return;
      }
      const { platform } = params;
      await respondUnavailableOnThrow(respond, async () => {
        const requester = createWebPushRequestGuard(options);
        requester.assertCurrent();
        const existing = await loadNativePushRegistration(deviceId);
        // The ticket is bound to the token on that relay; a new key alone needs no new ticket.
        let ticket =
          existing &&
          existing.token === params.token &&
          existing.platform === platform &&
          existing.relayUrl === relayUrl
            ? existing.ticket
            : undefined;
        if (!ticket) {
          const relay = await registerNativePushWithRelay({
            relayUrl,
            token: params.token,
            platform,
          });
          if (!relay.ok) {
            if (relay.reason === "token-gone") {
              respondError(
                respond,
                ErrorCodes.INVALID_REQUEST,
                "the push relay reports this token reaches no device",
              );
              return;
            }
            respondError(
              respond,
              ErrorCodes.UNAVAILABLE,
              "the push relay did not register this device",
              { details: { reason: relay.reason } },
            );
            return;
          }
          ticket = relay.ticket;
        }
        requester.assertCurrent();
        const accepts = NATIVE_PUSH_NOTICE_KINDS.filter((kind) => params.accepts?.includes(kind));
        await upsertNativePushRegistration({
          deviceId,
          userProfileId: userProfileId ?? null,
          platform,
          token: params.token,
          key: params.key,
          ticket,
          relayUrl,
          registeredAtMs: Date.now(),
          ...(accepts.length > 0 ? { accepts } : {}),
          ...(params.client ? { client: params.client } : {}),
        });
        respond(true, { registered: true, platform }, undefined);
      });
    },
  ),

  // The page's own report of whether it is in front, and of the session it shows, kept on this
  // connection only. It decides whether the person is looking at this device and at what
  // (attention-presence.ts). A session in front is viewed, so its delivered native notices are
  // cleared on the viewer's phones.
  "push.presence.set": defineValidatedGatewayHandler(
    "push.presence.set",
    validatePushPresenceSetParams,
    ({ params, respond, client, context }) => {
      if (!client?.connId) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "presence needs a connection");
        return;
      }
      recordAttentionPresence(client, params);
      respond(true, { visible: params.visible }, undefined);
      if (params.visible && params.sessionKey) {
        void withdrawViewedThread({
          viewer: client,
          sessionKey: params.sessionKey,
          listClients: () => {
            const clients: GatewayClient[] = [];
            context.getClientConnIds?.((entry) => {
              clients.push(entry);
              return false;
            });
            return clients;
          },
          broadcast: (connIds, payload) =>
            context.broadcastToConnIds(ATTENTION_WITHDRAW_EVENT, payload, connIds),
          getRuntimeConfig: context.getRuntimeConfig,
        });
      }
    },
  ),

  "attention.withdrawals.since": defineValidatedGatewayHandler(
    "attention.withdrawals.since",
    validateAttentionWithdrawalsSinceParams,
    async ({ params, respond, client }) => {
      if (!client) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "withdrawals need a connection");
        return;
      }
      await respondUnavailableOnThrow(respond, async () => {
        respond(
          true,
          await readAttentionWithdrawalsSince({ client, cursor: params.cursor }),
          undefined,
        );
      });
    },
  ),

  "push.native.unregister": defineValidatedGatewayHandler(
    "push.native.unregister",
    validatePushNativeUnregisterParams,
    async ({ respond, client }) => {
      const deviceId = normalizeOptionalString(client?.connect.device?.id);
      if (!deviceId) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "native push requires a paired device");
        return;
      }
      await respondUnavailableOnThrow(respond, async () => {
        respond(true, { removed: await deleteNativePushRegistration(deviceId) }, undefined);
      });
    },
  ),

  "push.web.vapidPublicKey": defineValidatedGatewayHandler(
    "push.web.vapidPublicKey",
    validateWebPushVapidPublicKeyParams,
    async ({ respond }) => {
      await respondUnavailableOnThrow(respond, async () => {
        const vapid = await resolveVapidKeys();
        respond(true, { vapidPublicKey: vapid.publicKey }, undefined);
      });
    },
  ),

  "push.web.subscribe": defineValidatedGatewayHandler(
    "push.web.subscribe",
    validateWebPushSubscribeParams,
    async (options) => {
      const { params, respond, client, context } = options;

      const deviceId = normalizeOptionalString(client?.connect.device?.id);
      if (!deviceId) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "paired browser device identity required",
        );
        return;
      }
      const userProfileId = normalizeOptionalString(client?.authenticatedUserProfile?.profileId);
      if (isNamedOperatorRoleEnforcementEnabled(context.getRuntimeConfig()) && !userProfileId) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "Web Push requires an authenticated user profile when Gateway roles are enabled",
        );
        return;
      }

      await respondUnavailableOnThrow(respond, async () => {
        try {
          const requester = createWebPushRequestGuard(options);
          const principal = client?.internal?.openclawIdPrincipal;
          const grant = principal && openClawIdGrantPrincipalSchema.safeParse(principal).data;
          const devicePeer =
            principal && !grant ? await prepareDeviceTokenBindingLookup() : undefined;
          const guard = requester.prepareMutation();
          const assertCurrent = () => {
            guard.assertCurrent();
            if (
              principal &&
              (grant
                ? !isOpenClawIdTunnelPrincipalCurrent(principal)
                : devicePeer?.(deviceId, "operator") !== principal.peerKey)
            ) {
              throw new Error(
                "OpenClaw ID browser binding is unavailable; reconnect before subscribing",
              );
            }
          };
          assertCurrent();
          const subscription = await registerWebPushSubscription({
            endpoint: params.endpoint,
            keys: params.keys,
            binding: {
              deviceId,
              userProfileId: userProfileId ?? null,
              ...(grant ? { openclawIdPrincipal: grant } : {}),
            },
            guard: { ...guard, assertCurrent },
          });
          respond(true, { subscriptionId: subscription.subscriptionId }, undefined);
        } catch (error) {
          if (!(error instanceof WebPushSubscriptionBindingError)) {
            throw error;
          }
          respondWebPushForbidden(respond, error.message);
        }
      });
    },
  ),

  "push.web.unsubscribe": defineValidatedGatewayHandler(
    "push.web.unsubscribe",
    validateWebPushUnsubscribeParams,
    async (options) => {
      const { params, respond } = options;

      await respondUnavailableOnThrow(respond, async () => {
        await withAuthorizedWebPushSubscription(params.endpoint, options, (authorized) =>
          authorized.deferMutation(clearBoundWebPushSubscription, (removed) => ({ removed })),
        );
      });
    },
  ),

  "push.web.preferences.get": defineValidatedGatewayHandler(
    "push.web.preferences.get",
    validateWebPushPreferencesGetParams,
    async (options) => {
      const { params, respond } = options;
      if (params.endpoint === undefined) {
        await respondUnavailableOnThrow(respond, () => readLocalNotificationPreferences(options));
        return;
      }
      await withAuthorizedWebPushSubscription(params.endpoint, options, async (authorized) => {
        const { subscription } = authorized;
        const currentProfileId = authorized.assertCurrent();
        const storedUser = currentProfileId
          ? await getCanonicalUserPreferences(currentProfileId, [WEB_PUSH_USER_PREFERENCES_KEY])
          : undefined;
        authorized.assertCurrent();
        if (currentProfileId && storedUser?.profileId !== currentProfileId) {
          throw new Error("Web Push requester profile changed");
        }
        const user = normalizeWebPushNotificationPreferences(
          storedUser?.entries[WEB_PUSH_USER_PREFERENCES_KEY],
        );
        respond(
          true,
          {
            durableIdentity: Boolean(currentProfileId),
            user,
            device: subscription.devicePreferences,
            effective: resolveEffectiveWebPushPreferences({
              user,
              device: subscription.devicePreferences,
            }),
          },
          undefined,
        );
        return undefined;
      });
    },
  ),

  "push.web.preferences.set": defineValidatedGatewayHandler(
    "push.web.preferences.set",
    validateWebPushPreferencesSetParams,
    async (options) => {
      const { params, respond } = options;
      if (!params.endpoint && !hasValidWebPushQuietHoursTimeZone(params.preferences)) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "invalid notification quiet-hours time zone",
        );
        return;
      }
      if (params.endpoint === undefined) {
        await respondUnavailableOnThrow(respond, () =>
          writeLocalNotificationPreferences({ ...options, params }),
        );
        return;
      }
      await withAuthorizedWebPushSubscription(params.endpoint, options, async (authorized) => {
        const currentProfileId = authorized.assertCurrent();
        if (!hasValidWebPushQuietHoursTimeZone(params.preferences)) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            "invalid notification quiet-hours time zone",
          );
          return undefined;
        }
        if (params.scope === "user") {
          if (!currentProfileId) {
            respondError(
              respond,
              ErrorCodes.INVALID_REQUEST,
              "user defaults require a durable authenticated profile",
            );
            return undefined;
          }
          await saveUserNotificationDefaults({
            options,
            currentProfileId,
            assertCurrent: authorized.assertCurrent,
            preferences: params.preferences,
          });
          return undefined;
        }
        const preferences = normalizeWebPushDevicePreferences(params.preferences);
        return authorized.deferMutation(
          (target) => setWebPushSubscriptionPreferences({ ...target, preferences }),
          () => ({ scope: "device", preferences }),
        );
      });
    },
  ),

  "push.web.test": defineValidatedGatewayHandler(
    "push.web.test",
    validateWebPushTestParams,
    async ({ params, respond, context }) => {
      const title = normalizeOptionalString(params.title) ?? "OpenClaw";
      const body = normalizeOptionalString(params.body) ?? "Web push test notification";

      await respondUnavailableOnThrow(respond, async () => {
        const results = await sendWebPushTest(context.getRuntimeConfig, { title, body });
        if (results.length === 0) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            "No browsers can receive a test notification.",
          );
          return;
        }
        if (!results.some((result) => result.ok)) {
          respondError(respond, ErrorCodes.UNAVAILABLE, "all web push deliveries failed", {
            details: { results },
          });
          return;
        }
        respond(true, { results }, undefined);
      });
    },
  ),
} satisfies GatewayRequestHandlers;
