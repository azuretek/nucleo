// Native push attention notifications, for shells whose web view has no Web Push (an iPhone or
// Android app). Each registration belongs to one paired device. The decision is the one every
// transport shares: the device's current pairing and scopes, the account defaults with that device's
// own overrides, the producer's visibility rule and the session scope, all through
// notification-target-gate. The copy and path are Web Push's. Only a device nobody is looking at is
// sent anything, by the presence rule every transport shares (attention-presence.ts): an open
// connection alone is not presence, because iOS keeps a suspended app's socket open. A device whose
// page shows the alert's session is skipped as `viewing`, and one in front on anything else as
// `present`, since its Control UI shows an in-app banner (src/shared/attention-rules.ts). Each
// notice names its session's thread and how strongly it may interrupt, and a delivered thread is
// cleared once that session is viewed (native-attention-clear.ts). Every device
// considered gets one decision: an info log line (a failure is a warning), and a diagnostic
// event the exporters trace and count (notification-decision-telemetry.ts).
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
import {
  attentionInterruption,
  attentionItem,
  attentionSkipReason,
  attentionThread,
} from "../shared/attention-rules.js";
import { getUserPreferenceValues } from "../state/user-preferences.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { deviceAttention } from "./attention-presence.js";
import { noteAttentionDelivered } from "./attention-withdraw.js";
import { readNotificationSessionLabel } from "./event-web-push.js";
import type { ExecApprovalRecord } from "./exec-approval-manager.js";
import {
  currentNotificationRecipientProfileId,
  prepareNotificationAgentName,
  readNotificationAgentLabels,
  resolveNotificationPath,
  withNotificationSessionFacts,
} from "./notification-authority.js";
import { recordNotificationDecision } from "./notification-decision-telemetry.js";
import type { NotificationDestination } from "./notification-delivery.js";
import { prepareDeviceInUseGate, type DeviceInUseGate } from "./notification-device-in-use.js";
import {
  approvalNotificationIntent,
  approvalRequestDetail,
  renderPushNotificationCopy,
  type NotificationIntent,
} from "./notification-intent.js";
import { notificationTargetSkipReason } from "./notification-target-gate.js";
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

/** Why a device was not sent an alert, as its decision log line says. */
type NativeSkipReason = string;

/** Enough of a device id to tell devices apart in a log, and nothing a token or key is made of. */
function logDeviceId(deviceId: string): string {
  return deviceId.slice(0, 12);
}

export function createNativeAttentionPushDestination(params: {
  getRuntimeConfig: () => OpenClawConfig;
  /**
   * Open connections; a device whose page is in front, or shows the alert's session
   * (attention-presence.ts), is not sent native push.
   */
  listClients: () => Iterable<GatewayClient>;
  getSessionRowProjection?: () => Pick<SessionRowProjection, "readCapabilityEntry"> | undefined;
  baseDir?: string;
  fetchImpl?: NativePushRelayFetch;
}): NativeAttentionPushDestination {
  const { getRuntimeConfig } = params;
  /** `viewing` or `present` when someone looks at the device, else undefined. */
  const lookingAt = (
    registration: Pick<NativePushRegistration, "deviceId">,
    intent: NotificationIntent,
  ) =>
    attentionSkipReason(
      deviceAttention(params.listClients(), registration.deviceId, attentionItem(intent)),
    );

  /** A device that is no longer paired, or whose operator token was revoked, is forgotten. */
  const forget = (registration: NativePushRegistration, reason: string) => {
    void deleteNativePushRegistration(registration.deviceId, {
      token: registration.token,
      baseDir: params.baseDir,
    })
      .then((removed) => {
        if (removed) {
          // Important, but needs no action: the device is gone, revoked or unpaired.
          log.warn("native push registration removed", { reason, platform: registration.platform });
        }
      })
      .catch((error: unknown) => {
        // The registration store could not be written.
        log.error("native push registration could not be removed", {
          reason,
          error: formatErrorMessage(error),
        });
      });
  };

  /** Recipients that pass every gate; `skipped` gains the reason for each device that does not. */
  const prepareRecipients = async (
    intent: NotificationIntent,
    registrations: NativePushRegistration[],
    skipped: Map<string, NativeSkipReason>,
    inUseGate: DeviceInUseGate,
  ) => {
    const skipAll = (reason: NativeSkipReason) => {
      for (const { deviceId } of registrations) {
        if (!skipped.has(deviceId)) {
          skipped.set(deviceId, reason);
        }
      }
    };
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
                skipped.set(registration.deviceId, "device-removed");
              } else if (device.tokens?.[OPERATOR_ROLE]?.revokedAtMs) {
                forget(registration, "device-revoked");
                skipped.set(registration.deviceId, "device-revoked");
              }
            }
            const path = resolveNotificationPath(intent, cfg);
            if (path === undefined) {
              skipAll("no-source");
              return undefined;
            }
            const recipientProfileId = currentNotificationRecipientProfileId(intent, catalog);
            if (intent.recipient && !recipientProfileId) {
              skipAll("recipient");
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
              const { deviceId } = target.subscription;
              if (intent.recipient && target.userProfileId !== recipientProfileId) {
                skipped.set(deviceId, "recipient");
                continue;
              }
              const reason = notificationTargetSkipReason({
                intent,
                snapshot,
                client: webPushTargetClient(target),
                profileId: target.userProfileId,
                preferences: target.preferences,
                readProjection: () => params.getSessionRowProjection?.(),
                readProfileId,
              });
              if (reason) {
                skipped.set(deviceId, reason);
                continue;
              }
              const notInUse = inUseGate({ deviceId, profileId: target.userProfileId });
              if (notInUse) {
                skipped.set(deviceId, notInUse);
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

  /**
   * Resolves with the number of devices the relay accepted the intent for. Decides once per
   * registered device: sent, failed, or skipped with the reason, logged at info (a failure at
   * warn) and emitted as a diagnostic event. Neither carries a token, key, copy or session key,
   * and the event carries no device id either.
   */
  const deliverIntent = async (
    intent: NotificationIntent,
    isCurrent?: () => boolean,
  ): Promise<number> => {
    const startedAtMs = Date.now();
    const decided = new Set<string>();
    const decide = (
      registration: NativePushRegistration,
      decision: "sent" | "skipped" | "failed",
      reason?: NativeSkipReason,
      extra: Record<string, unknown> = {},
    ) => {
      if (decided.has(registration.deviceId)) {
        return;
      }
      decided.add(registration.deviceId);
      const fields = {
        category: intent.category,
        decision,
        ...(reason ? { reason } : {}),
        platform: registration.platform,
        device: logDeviceId(registration.deviceId),
        ...extra,
      };
      // A lost alert is an error; a token the relay reports gone (the registration is then
      // removed) and native push switched off by config are warnings; every other decision is info.
      const level =
        decision === "failed"
          ? reason === "relay-gone"
            ? "warn"
            : "error"
          : reason === "relay-off"
            ? "warn"
            : "info";
      log[level]("native push decision", fields);
      recordNotificationDecision({
        transport: "native",
        category: intent.category,
        outcome: decision,
        ...(reason ? { reason } : {}),
        startedAtMs,
        ...(typeof extra.sendDurationMs === "number"
          ? { sendDurationMs: extra.sendDurationMs }
          : {}),
      });
    };
    const all = await listNativePushRegistrations(params.baseDir);
    if (all.length === 0) {
      return 0;
    }
    const relayUrl = resolveNativePushRelayUrl(getRuntimeConfig());
    if (!relayUrl) {
      for (const registration of all) {
        decide(registration, "skipped", "relay-off");
      }
      return 0;
    }
    const registrations = all.filter((registration) => {
      const looking = lookingAt(registration, intent);
      if (looking) {
        decide(registration, "skipped", looking);
        return false;
      }
      return true;
    });
    if (registrations.length === 0) {
      return 0;
    }
    const skipped = new Map<string, NativeSkipReason>();
    // A device the shared target list left out is not a current target: unpaired or lacking scope.
    const finish = () => {
      for (const registration of registrations) {
        decide(registration, "skipped", skipped.get(registration.deviceId) ?? "scope");
      }
    };
    const prepared = await prepareRecipients(
      intent,
      registrations,
      skipped,
      await prepareDeviceInUseGate(params.listClients()),
    );
    if (!prepared || prepared.recipients.length === 0) {
      finish();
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
      for (const { target } of recipients) {
        decide(target.subscription.registration, "skipped", "stale");
      }
      finish();
      return 0;
    }
    const agentLabels = readNotificationAgentLabels(intent, cfg, preparedName);
    const thread = attentionThread(intent);
    const interruption = attentionInterruption(intent.category);
    const sends = recipients.flatMap(({ target, sessionLabel }) => {
      const { registration } = target.subscription;
      // A device someone started looking at while this was prepared shows the source itself.
      const looking = lookingAt(registration, intent);
      if (looking) {
        decide(registration, "skipped", looking);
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
          thread,
          interruption,
          at: Date.now(),
        }),
      );
      if (!sealed) {
        // The notice could not be sealed within the relay's limit: this alert is lost.
        decide(registration, "failed", "too-large");
        return [];
      }
      const sendStartedAtMs = Date.now();
      return [
        sendNativePushThroughRelay({
          registration,
          sealed,
          ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
        }).then((outcome) => {
          const sendDurationMs = Date.now() - sendStartedAtMs;
          if (outcome.result === "sent") {
            void noteAttentionDelivered([
              {
                profileId: registration.userProfileId,
                deviceId: registration.deviceId,
                transport: "native",
                thread,
                tag: intent.tag,
              },
            ]);
            decide(registration, "sent", undefined, { sendDurationMs });
          } else if (outcome.result === "gone") {
            forget(registration, "relay-gone");
            decide(registration, "failed", "relay-gone", { sendDurationMs });
          } else {
            decide(registration, "failed", "relay-error", {
              sendDurationMs,
              ...(outcome.status !== undefined ? { status: outcome.status } : {}),
              ...(outcome.detail ? { error: outcome.detail } : {}),
            });
          }
          return outcome.result === "sent" ? 1 : 0;
        }),
      ];
    });
    const sent = await Promise.all(sends);
    finish();
    return sent.reduce<number>((total, count) => total + count, 0);
  };

  return {
    deliver(intent) {
      void deliverIntent(intent).catch((error: unknown) => {
        log.error("native push delivery could not complete", {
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
