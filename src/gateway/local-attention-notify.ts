// Live attention notifications for connected Control UI clients that hold no push
// subscription, such as a desktop shell. A client that declares `notifications.local` is its own
// target, keyed by its paired device: the decision, copy and path are Web Push's, read from the
// same intent with the same preferences, scopes and session visibility, and the client decides
// only whether its window already shows the source, from its own document visibility and focus,
// the same reading it reports for native push presence (attention-presence.ts). A page that reports
// the session it shows is a target too, whether or not it can show a system notification, because
// it shows an in-app banner while it is in front on something else; one that shows the alert's
// session is skipped as `viewing` (src/shared/attention-rules.ts). Every connection
// considered gets one decision, logged at info and emitted as a diagnostic event
// (notification-decision-telemetry.ts).
import { normalizeOptionalString } from "@openclaw/normalization-core";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../packages/gateway-protocol/src/client-info.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  WEB_PUSH_USER_PREFERENCES_KEY,
  localNotificationDevicePreferencesKey,
  resolveEffectiveWebPushPreferences,
} from "../infra/push-web-preferences.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  attentionInterruption,
  attentionItem,
  attentionThread,
  type AttentionInterruption,
} from "../shared/attention-rules.js";
import { roleScopesAllow } from "../shared/operator-scope-compat.js";
import { getUserPreferenceValues } from "../state/user-preferences.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { connectionAttention, reportsAttentionSession } from "./attention-presence.js";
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
  foldNotificationSubtitle,
  renderPushNotificationCopy,
  type NotificationIntent,
} from "./notification-intent.js";
import { notificationTargetSkipReason } from "./notification-target-gate.js";
import { isApprovalRecordVisibleToClient } from "./server-methods/approval-record-lookup.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import type { SessionRowProjection } from "./session-row-projection.js";

export const ATTENTION_NOTIFY_EVENT = "attention.notify";
const OPERATOR_ROLE = "operator";
const log = createSubsystemLogger("gateway/local-notifications");

/** What a client shows: the copy and path a push would carry, and the session it is about. */
export type AttentionNotifyPayload = {
  category: NotificationIntent["category"];
  title: string;
  body: string;
  /** Dedupe key; a later notification with the same tag replaces the earlier one. */
  tag: string;
  /** Control UI path without a leading slash, naming the exact item. */
  path: string;
  /** The one session the notification is about, so a window showing it can stay quiet. */
  sessionKey?: string;
  /** Its session's thread: a later alert in it replaces this one, and viewing it clears it. */
  thread: string;
  /** `time-sensitive` for approvals and questions, which block work. */
  interruption: AttentionInterruption;
  at: number;
};

export type LocalAttentionDestination = NotificationDestination & {
  /** Sends a pending approval's request alert; resolves with the number of clients reached. */
  handleApprovalRequested: <TPayload>(record: ExecApprovalRecord<TPayload>) => Promise<number>;
};

/** True when the page shows attention.notify as a system notification itself. */
function showsSystemNotifications(client: GatewayClient): boolean {
  return hasGatewayClientCap(client.connect.caps, GATEWAY_CLIENT_CAPS.NOTIFICATIONS_LOCAL);
}

/**
 * An open operator connection from a paired device whose page shows attention.notify itself: as a
 * system notification (it declares `notifications.local`), or as an in-app banner (it reports
 * the session it shows).
 */
export function isAttentionEventClient(client: GatewayClient): boolean {
  return Boolean(
    client.connId &&
    !client.invalidated &&
    client.connect.device?.id &&
    (client.connect.role ?? OPERATOR_ROLE) === OPERATOR_ROLE &&
    (showsSystemNotifications(client) || reportsAttentionSession(client)),
  );
}

type LocalRecipient = {
  client: GatewayClient;
  profileId: string | null;
  preferences: ReturnType<typeof resolveEffectiveWebPushPreferences>;
  sessionLabel?: string;
};

export function createLocalAttentionDestination(params: {
  getRuntimeConfig: () => OpenClawConfig;
  listClients: () => Iterable<GatewayClient>;
  send: (connIds: ReadonlySet<string>, payload: AttentionNotifyPayload) => void;
  getSessionRowProjection?: () => Pick<SessionRowProjection, "readCapabilityEntry"> | undefined;
}): LocalAttentionDestination {
  const { getRuntimeConfig } = params;

  const hasScopes = (intent: NotificationIntent, client: GatewayClient) =>
    roleScopesAllow({
      role: OPERATOR_ROLE,
      requestedScopes: intent.requiredScopes,
      allowedScopes: client.connect.scopes ?? [],
    });

  /** Connections whose current scopes grant the intent; rechecked right before sending. */
  const listCandidates = (intent: NotificationIntent) =>
    [...params.listClients()].filter(
      (client) => isAttentionEventClient(client) && hasScopes(intent, client),
    );

  /** Recipients that pass every gate; `skipped` gains the reason for each client that does not. */
  const prepareRecipients = async (
    intent: NotificationIntent,
    listed: GatewayClient[],
    skipped: Map<GatewayClient, string>,
    inUseGate: DeviceInUseGate,
  ) => {
    const skipAll = (reason: string) => {
      for (const client of listed) {
        if (!skipped.has(client)) {
          skipped.set(client, reason);
        }
      }
    };
    const catalog = await prepareUserProfileCatalog();
    try {
      const readProfileId = (id: string) => {
        try {
          return catalog.readCurrentIdentity(id)?.profileId;
        } catch {
          return undefined;
        }
      };
      const profileOf = (client: GatewayClient) => {
        const reference = client.authenticatedUserProfile?.profileId;
        return reference ? (readProfileId(reference) ?? null) : null;
      };
      const profileIds = [...new Set(listed.flatMap((client) => profileOf(client) ?? []))];
      const { values: accountDefaults } = await getUserPreferenceValues(
        profileIds,
        WEB_PUSH_USER_PREFERENCES_KEY,
      );
      const deviceOverrides = new Map<string, Map<string, unknown>>();
      for (const client of listed) {
        const key = localNotificationDevicePreferencesKey(client.connect.device?.id ?? "");
        if (!deviceOverrides.has(key)) {
          deviceOverrides.set(key, (await getUserPreferenceValues(profileIds, key)).values);
        }
      }
      return await withNotificationSessionFacts(
        { getRuntimeConfig, sessionKeys: intent.sessionKeys, agentId: intent.agentId },
        async (facts) => {
          await facts.publication(intent.recipient?.prepare)?.();
          const cfg = getRuntimeConfig();
          const snapshot = { cfg, sessions: facts.read(cfg) };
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
          // A connection that closed or lost scope while settings loaded is not a target.
          const current = new Set(listCandidates(intent));
          let sessionLabel: { value: string | undefined } | undefined;
          const recipients: LocalRecipient[] = [];
          for (const client of listed) {
            if (!current.has(client)) {
              skipped.set(client, "closed");
              continue;
            }
            const profileId = profileOf(client);
            if (client.authenticatedUserProfile?.profileId && !profileId) {
              skipped.set(client, "profile-gone");
              continue;
            }
            if (intent.recipient && profileId !== recipientProfileId) {
              skipped.set(client, "recipient");
              continue;
            }
            const deviceKey = localNotificationDevicePreferencesKey(
              client.connect.device?.id ?? "",
            );
            const preferences = resolveEffectiveWebPushPreferences({
              user: profileId ? accountDefaults.get(profileId) : undefined,
              device: profileId ? deviceOverrides.get(deviceKey)?.get(profileId) : undefined,
            });
            const reason = notificationTargetSkipReason({
              intent,
              snapshot,
              client,
              profileId,
              preferences,
              readProjection: () => params.getSessionRowProjection?.(),
              readProfileId,
            });
            if (reason) {
              skipped.set(client, reason);
              continue;
            }
            const notInUse = inUseGate({ deviceId: client.connect.device?.id ?? "", profileId });
            if (notInUse) {
              skipped.set(client, notInUse);
              continue;
            }
            if (preferences.detailLevel !== "private") {
              sessionLabel ??= {
                value: readNotificationSessionLabel(
                  intent,
                  snapshot,
                  params.getSessionRowProjection?.(),
                ),
              };
            }
            recipients.push({ client, profileId, preferences, sessionLabel: sessionLabel?.value });
          }
          return { cfg, path, recipients };
        },
      );
    } finally {
      catalog.release();
    }
  };

  /**
   * Resolves with the number of connections the intent reached. Decides once per declaring
   * connection: sent, or skipped with the reason, logged at info and emitted as a diagnostic
   * event. Neither carries copy or a session key, and the event carries no device id either.
   */
  const deliverIntent = async (
    intent: NotificationIntent,
    isCurrent?: () => boolean,
  ): Promise<number> => {
    const startedAtMs = Date.now();
    const decided = new Set<GatewayClient>();
    const decide = (client: GatewayClient, decision: "sent" | "skipped", reason?: string) => {
      if (decided.has(client)) {
        return;
      }
      decided.add(client);
      log.info("local notification decision", {
        category: intent.category,
        decision,
        ...(reason ? { reason } : {}),
        device: (client.connect.device?.id ?? "").slice(0, 12),
      });
      recordNotificationDecision({
        transport: "local",
        category: intent.category,
        outcome: decision,
        ...(reason ? { reason } : {}),
        startedAtMs,
      });
    };
    const listed: GatewayClient[] = [];
    const item = attentionItem(intent);
    for (const client of params.listClients()) {
      if (!isAttentionEventClient(client)) {
        continue;
      }
      if (!hasScopes(intent, client)) {
        decide(client, "skipped", "scope");
        continue;
      }
      const outcome = connectionAttention(client, item);
      // Rules 1 and 2: the page shows this session, so nothing interrupts it.
      if (outcome === "none" || outcome === "pill") {
        decide(client, "skipped", "viewing");
        continue;
      }
      // A banner-only page that is not in front shows nothing; its device's push carries the alert.
      if (outcome === "system" && !showsSystemNotifications(client)) {
        decide(client, "skipped", "away");
        continue;
      }
      listed.push(client);
    }
    if (listed.length === 0) {
      return 0;
    }
    const skipped = new Map<GatewayClient, string>();
    const finish = () => {
      for (const client of listed) {
        decide(client, "skipped", skipped.get(client) ?? "closed");
      }
    };
    const prepared = await prepareRecipients(
      intent,
      listed,
      skipped,
      await prepareDeviceInUseGate(params.listClients()),
    );
    if (!prepared || prepared.recipients.length === 0) {
      finish();
      return 0;
    }
    const { cfg, path, recipients } = prepared;
    // Private copy names no agent, so only a named recipient needs its identity file read.
    const preparedName = recipients.some(({ preferences }) => preferences.detailLevel !== "private")
      ? await prepareNotificationAgentName(intent, cfg)
      : undefined;
    // Facts and profile leases are released: the one bounded summary holds neither.
    const summary = recipients.some(({ preferences }) => preferences.detailLevel === "detailed")
      ? await intent.readSummary?.()
      : undefined;
    if ((intent.recipient && !intent.recipient.isCurrent()) || (isCurrent && !isCurrent())) {
      for (const { client } of recipients) {
        decide(client, "skipped", "stale");
      }
      finish();
      return 0;
    }
    const agentLabels = readNotificationAgentLabels(intent, cfg, preparedName);
    const current = new Set(listCandidates(intent));
    const thread = attentionThread(intent);
    const interruption = attentionInterruption(intent.category);
    const at = Date.now();
    const groups = new Map<string, { payload: AttentionNotifyPayload; clients: GatewayClient[] }>();
    for (const { client, preferences, sessionLabel } of recipients) {
      if (!current.has(client) || !client.connId) {
        continue;
      }
      // The Notification API has no subtitle line, so the agent joins the title.
      const copy = foldNotificationSubtitle(
        renderPushNotificationCopy(
          intent,
          preferences.detailLevel,
          { sessionLabel, ...agentLabels },
          summary,
        ),
      );
      const payload: AttentionNotifyPayload = {
        category: intent.category,
        title: `${preferences.label ? `${preferences.label} · ` : ""}${copy.title}`,
        body: copy.body,
        tag: intent.tag,
        path,
        ...(intent.sessionKeys.length === 1 ? { sessionKey: intent.sessionKeys[0] } : {}),
        thread,
        interruption,
        at,
      };
      const key = JSON.stringify(payload);
      const group = groups.get(key) ?? { payload, clients: [] };
      group.clients.push(client);
      groups.set(key, group);
    }
    const profileOf = new Map(recipients.map(({ client, profileId }) => [client, profileId]));
    let reached = 0;
    const delivered: Parameters<typeof noteAttentionDelivered>[0][number][] = [];
    for (const { payload, clients } of groups.values()) {
      params.send(new Set(clients.map((client) => client.connId ?? "")), payload);
      for (const client of clients) {
        decide(client, "sent");
        delivered.push({
          profileId: profileOf.get(client),
          deviceId: client.connect.device?.id,
          transport: "local",
          thread,
          tag: intent.tag,
        });
      }
      reached += clients.length;
    }
    void noteAttentionDelivered(delivered);
    finish();
    return reached;
  };

  return {
    deliver(intent) {
      void deliverIntent(intent).catch((error: unknown) => {
        log.error("local notification delivery could not complete", {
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
        // The live connection is the reviewer, as it is for the approval broadcast itself.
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

/** The local destination as a request handler reaches it, through its request context. */
export function createRequestLocalAttentionDestination(context: {
  getRuntimeConfig: () => OpenClawConfig;
  getClientConnIds?: (filter?: (client: GatewayClient) => boolean) => ReadonlySet<string>;
  broadcastToConnIds: (event: string, payload: unknown, connIds: ReadonlySet<string>) => void;
  sessionRowProjectionOwner?: object;
}): LocalAttentionDestination {
  return createLocalAttentionDestination({
    getRuntimeConfig: context.getRuntimeConfig,
    listClients: () => {
      const clients: GatewayClient[] = [];
      context.getClientConnIds?.((client) => {
        if (isAttentionEventClient(client)) {
          clients.push(client);
        }
        return false;
      });
      return clients;
    },
    send: (connIds, payload) =>
      context.broadcastToConnIds(ATTENTION_NOTIFY_EVENT, payload, connIds),
    getSessionRowProjection: () => getSessionRowProjection(context),
  });
}
