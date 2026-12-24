// Native push attention notifications, for shells whose web view has no Web Push (an iPhone or
// Android app). Each registration belongs to one paired device. The decision is the one every
// transport shares: the device's current pairing and scopes, the account defaults with that device's
// own overrides, the producer's visibility rule and the session scope, all through
// notification-target-gate. The copy and path are Web Push's. Only a device with no open connection
// is sent anything: an open one is the app in front, which needs no alert.
import { normalizeOptionalString } from "@openclaw/normalization-core";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withCurrentDevicePairingSnapshot } from "../infra/device-pairing-worker.js";
import { truncateGraphemes } from "../infra/notification-text.js";
import {
  NATIVE_PUSH_SEALED_MAX,
  deleteNativePushRegistration,
  listNativePushRegistrations,
  nativePushNotice,
  resolveNativePushRelayUrl,
  sealNativePushNotice,
  sendNativePushThroughRelay,
  type NativePushNotice,
  type NativePushRegistration,
  type NativePushRelayFetch,
} from "../infra/push-native.js";
import {
  WEB_PUSH_USER_PREFERENCES_KEY,
  localNotificationDevicePreferencesKey,
  normalizeWebPushDevicePreferences,
} from "../infra/push-web-preferences.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getUserPreferenceValues } from "../state/user-preferences.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { readNotificationSessionLabel } from "./event-web-push.js";
import type { ExecApprovalRecord } from "./exec-approval-manager.js";
import {
  currentNotificationRecipientProfileId,
  prepareNotificationAgentName,
  readNotificationAgentLabels,
  resolveNotificationPath,
  withNotificationSessionFacts,
} from "./notification-authority.js";
import type { NotificationDestination } from "./notification-delivery.js";
import {
  approvalNotificationIntent,
  approvalRequestDetail,
  renderPushNotificationCopy,
  type NotificationIntent,
} from "./notification-intent.js";
import { canNotificationTargetReceive } from "./notification-target-gate.js";
import { prepareDeviceTokenBindingLookup } from "./openclaw-id/device-token-binding.js";
import { prepareOpenClawIdTunnelPrincipalLookup } from "./openclaw-id/tunnel-principal.js";
import { isApprovalRecordVisibleToClient } from "./server-methods/approval-record-lookup.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import {
  listCurrentWebPushTargets,
  webPushTargetClient,
  type CurrentWebPushTarget,
} from "./web-push-authority.js";

const OPERATOR_ROLE = "operator";
/** A shorter body for a notice whose sealed form would not fit the relay's limit. */
const FALLBACK_BODY_MAX = 140;
const log = createSubsystemLogger("gateway/native-push");

export type NativeAttentionPushDestination = NotificationDestination & {
  /** Sends a pending approval's request alert; resolves with the number of devices reached. */
  handleApprovalRequested: <TPayload>(record: ExecApprovalRecord<TPayload>) => Promise<number>;
};

type NativeBinding = {
  deviceId: string;
  userProfileId: string | null;
  devicePreferences: ReturnType<typeof normalizeWebPushDevicePreferences>;
  registration: NativePushRegistration;
};

type NativeRecipient = {
  target: CurrentWebPushTarget<NativeBinding>;
  sessionLabel?: string;
};

/** True while the device holds an open connection to this Gateway. */
export function hasOpenDeviceConnection(clients: Iterable<GatewayClient>, deviceId: string) {
  for (const client of clients) {
    if (client.connId && !client.invalidated && client.connect.device?.id === deviceId) {
      return true;
    }
  }
  return false;
}

export function createNativeAttentionPushDestination(params: {
  getRuntimeConfig: () => OpenClawConfig;
  /** Open connections; a device with one is not sent native push. */
  listClients: () => Iterable<GatewayClient>;
  getSessionRowProjection?: () => Pick<SessionRowProjection, "readCapabilityEntry"> | undefined;
  baseDir?: string;
  fetchImpl?: NativePushRelayFetch;
}): NativeAttentionPushDestination {
  const { getRuntimeConfig } = params;
  const offline = (registration: Pick<NativePushRegistration, "deviceId">) =>
    !hasOpenDeviceConnection(params.listClients(), registration.deviceId);

  /** A device that is no longer paired, or whose operator token was revoked, is forgotten. */
  const forget = (registration: NativePushRegistration, reason: string) => {
    void deleteNativePushRegistration(registration.deviceId, {
      token: registration.token,
      baseDir: params.baseDir,
    })
      .then((removed) => {
        if (removed) {
          log.info("native push registration removed", { reason, platform: registration.platform });
        }
      })
      .catch((error: unknown) => {
        log.warn("native push registration could not be removed", {
          reason,
          error: formatErrorMessage(error),
        });
      });
  };

  const prepareRecipients = async (
    intent: NotificationIntent,
    registrations: NativePushRegistration[],
  ) => {
    const [devicePeer, principal] = await Promise.all([
      prepareDeviceTokenBindingLookup(),
      prepareOpenClawIdTunnelPrincipalLookup(),
    ]);
    return await withNotificationSessionFacts(
      { getRuntimeConfig, sessionKeys: intent.sessionKeys, agentId: intent.agentId },
      async (facts) => {
        await facts.publication(intent.recipient?.prepare)?.();
        const catalog = await prepareUserProfileCatalog();
        try {
          const readProfileId = (id: string) => {
            try {
              return catalog.readCurrentIdentity(id)?.profileId;
            } catch {
              return undefined;
            }
          };
          const profileIds = [
            ...new Set(
              registrations.flatMap((registration) =>
                registration.userProfileId ? (readProfileId(registration.userProfileId) ?? []) : [],
              ),
            ),
          ];
          const accountDefaults = await getUserPreferenceValues(
            profileIds,
            WEB_PUSH_USER_PREFERENCES_KEY,
          );
          // Each device's overrides are the ones Settings writes for it without a subscription.
          const bindings: NativeBinding[] = [];
          for (const registration of registrations) {
            const profileId = registration.userProfileId
              ? readProfileId(registration.userProfileId)
              : undefined;
            const overrides = profileId
              ? (
                  await getUserPreferenceValues(
                    [profileId],
                    localNotificationDevicePreferencesKey(registration.deviceId),
                  )
                ).values.get(profileId)
              : undefined;
            bindings.push({
              deviceId: registration.deviceId,
              userProfileId: registration.userProfileId,
              devicePreferences: normalizeWebPushDevicePreferences(overrides),
              registration,
            });
          }
          return await withCurrentDevicePairingSnapshot(params.baseDir, (pairedDevices) => {
            const cfg = getRuntimeConfig();
            const snapshot = { cfg, sessions: facts.read(cfg) };
            const paired = new Map(pairedDevices.map((device) => [device.deviceId, device]));
            for (const { registration } of bindings) {
              const device = paired.get(registration.deviceId);
              if (!device) {
                forget(registration, "device-removed");
              } else if (device.tokens?.[OPERATOR_ROLE]?.revokedAtMs) {
                forget(registration, "device-revoked");
              }
            }
            const path = resolveNotificationPath(intent, cfg);
            if (path === undefined) {
              return undefined;
            }
            const recipientProfileId = currentNotificationRecipientProfileId(intent, catalog);
            if (intent.recipient && !recipientProfileId) {
              return undefined;
            }
            const targets = listCurrentWebPushTargets({
              cfg,
              sessions: snapshot.sessions,
              subscriptions: bindings,
              pairedDevices,
              profile: catalog,
              preferences: accountDefaults.values,
              devicePeer,
              principal,
              requiredScopes: intent.requiredScopes,
              ...(intent.visibilityScopes ? { visibilityScopes: intent.visibilityScopes } : {}),
            });
            let sessionLabel: { value: string | undefined } | undefined;
            const recipients: NativeRecipient[] = [];
            for (const target of targets) {
              if (intent.recipient && target.userProfileId !== recipientProfileId) {
                continue;
              }
              if (
                !canNotificationTargetReceive({
                  intent,
                  snapshot,
                  client: webPushTargetClient(target),
                  profileId: target.userProfileId,
                  preferences: target.preferences,
                  readProjection: () => params.getSessionRowProjection?.(),
                  readProfileId,
                })
              ) {
                continue;
              }
              if (target.preferences.detailLevel !== "private") {
                sessionLabel ??= {
                  value: readNotificationSessionLabel(
                    intent,
                    snapshot,
                    params.getSessionRowProjection?.(),
                  ),
                };
              }
              recipients.push({ target, sessionLabel: sessionLabel?.value });
            }
            return { start: () => ({ cfg, path, recipients }) };
          });
        } finally {
          catalog.release();
        }
      },
    );
  };

  const sealWithinLimit = (key: string, notice: NativePushNotice): string | undefined => {
    const sealed = sealNativePushNotice(key, notice);
    if (sealed.length <= NATIVE_PUSH_SEALED_MAX) {
      return sealed;
    }
    const shorter = sealNativePushNotice(
      key,
      nativePushNotice({ ...notice, body: truncateGraphemes(notice.body, FALLBACK_BODY_MAX) }),
    );
    return shorter.length <= NATIVE_PUSH_SEALED_MAX ? shorter : undefined;
  };

  /** Resolves with the number of devices the relay accepted the intent for. */
  const deliverIntent = async (
    intent: NotificationIntent,
    isCurrent?: () => boolean,
  ): Promise<number> => {
    const relayUrl = resolveNativePushRelayUrl(getRuntimeConfig());
    if (!relayUrl) {
      return 0;
    }
    const registrations = (await listNativePushRegistrations(params.baseDir)).filter(offline);
    if (registrations.length === 0) {
      return 0;
    }
    const prepared = await prepareRecipients(intent, registrations);
    if (!prepared || prepared.recipients.length === 0) {
      return 0;
    }
    const { cfg, path, recipients } = prepared;
    // Private copy names no agent, so only a named recipient needs its identity file read.
    const preparedName = recipients.some(
      ({ target }) => target.preferences.detailLevel !== "private",
    )
      ? await prepareNotificationAgentName(intent, cfg)
      : undefined;
    // Facts and profile leases are released: the one bounded summary holds neither.
    const summary = recipients.some(({ target }) => target.preferences.detailLevel === "detailed")
      ? await intent.readSummary?.()
      : undefined;
    if ((intent.recipient && !intent.recipient.isCurrent()) || (isCurrent && !isCurrent())) {
      return 0;
    }
    const agentLabels = readNotificationAgentLabels(intent, cfg, preparedName);
    const sends = recipients.flatMap(({ target, sessionLabel }) => {
      const { registration } = target.subscription;
      // A device that connected while this was prepared shows the source itself.
      if (!offline(registration)) {
        return [];
      }
      const { preferences } = target;
      const copy = renderPushNotificationCopy(
        intent,
        preferences.detailLevel,
        { sessionLabel, ...agentLabels },
        summary,
      );
      const sealed = sealWithinLimit(
        registration.key,
        nativePushNotice({
          category: intent.category,
          title: `${preferences.label ? `${preferences.label} · ` : ""}${copy.title}`,
          // A guest agent goes on the subtitle line; an app without one still shows title and body.
          ...(copy.subtitle ? { subtitle: copy.subtitle } : {}),
          body: copy.body,
          tag: intent.tag,
          path,
          ...(intent.sessionKeys.length === 1 ? { sessionKey: intent.sessionKeys[0] } : {}),
        }),
      );
      if (!sealed) {
        return [];
      }
      return [
        sendNativePushThroughRelay({
          registration,
          sealed,
          ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
        }).then((outcome) => {
          if (outcome.result === "gone") {
            forget(registration, "relay-gone");
          } else if (outcome.result === "failed") {
            log.warn("native push send failed", {
              category: intent.category,
              platform: registration.platform,
              ...(outcome.status !== undefined ? { status: outcome.status } : {}),
              ...(outcome.detail ? { error: outcome.detail } : {}),
            });
          }
          return outcome.result === "sent" ? 1 : 0;
        }),
      ];
    });
    const sent = await Promise.all(sends);
    return sent.reduce<number>((total, count) => total + count, 0);
  };

  return {
    deliver(intent) {
      void deliverIntent(intent).catch((error: unknown) => {
        log.warn("native push delivery could not complete", {
          category: intent.category,
          error: formatErrorMessage(error),
          retry: false,
        });
      });
    },
    async handleApprovalRequested(record) {
      if (record.resolvedAtMs !== undefined || record.expiresAtMs <= Date.now()) {
        return 0;
      }
      const source = isRecord(record.request) ? record.request : undefined;
      const agentId = normalizeOptionalString(source?.agentId);
      const sessionKey = normalizeOptionalString(source?.sessionKey);
      const detail = approvalRequestDetail(source);
      const intent = approvalNotificationIntent({
        approvalId: record.id,
        terminal: false,
        ...(detail ? { detail } : {}),
        ...(agentId ? { agentId } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        // The paired device is the reviewer, as it is for an approval Web Push.
        canReceive: ({ cfg, client, sessionAccess }) =>
          isApprovalRecordVisibleToClient({ record, client, cfg, prepared: sessionAccess() }),
      });
      return await deliverIntent(
        intent,
        () => record.resolvedAtMs === undefined && record.expiresAtMs > Date.now(),
      );
    },
  };
}

/** The native destination as a request handler reaches it, through its request context. */
export function createRequestNativeAttentionPushDestination(context: {
  getRuntimeConfig: () => OpenClawConfig;
  getClientConnIds?: (filter?: (client: GatewayClient) => boolean) => ReadonlySet<string>;
  sessionRowProjectionOwner?: object;
}): NativeAttentionPushDestination {
  return createNativeAttentionPushDestination({
    getRuntimeConfig: context.getRuntimeConfig,
    listClients: () => {
      const clients: GatewayClient[] = [];
      context.getClientConnIds?.((client) => {
        if (client.connect.device?.id) {
          clients.push(client);
        }
        return false;
      });
      return clients;
    },
    getSessionRowProjection: () => getSessionRowProjection(context),
  });
}
