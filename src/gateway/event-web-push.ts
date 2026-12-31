import { createHash } from "node:crypto";
import {
  extractErrorCode,
  formatErrorMessage,
  readErrorName,
} from "@openclaw/normalization-core/error-coercion";
import pLimit from "p-limit";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  isWebPushQuietHours,
  normalizeWebPushDisplayLabel,
  webPushAgentAllowed,
  webPushDeviceCategoryMayNotify,
} from "../infra/push-web-preferences.js";
import {
  getWebPushEventBindings,
  prepareWebPushNotificationSender,
  type BoundWebPushSubscription,
  type WebPushSendResult,
} from "../infra/push-web.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  attentionInterruption,
  attentionItem,
  attentionSkipReason,
  attentionThread,
} from "../shared/attention-rules.js";
import { readUserProfileAliasRevision } from "../state/user-profile-events.js";
import { deviceAttention } from "./attention-presence.js";
import { noteAttentionDelivered, prepareCarriedWithdrawals } from "./attention-withdraw.js";
import { resolveControlUiWebPushUrl } from "./control-ui-shared.js";
import {
  currentNotificationRecipientProfileId,
  prepareNotificationAgentName,
  readNotificationAgentLabels,
  resolveNotificationPath,
  type NotificationAuthoritySnapshot,
} from "./notification-authority.js";
import { recordNotificationDecision } from "./notification-decision-telemetry.js";
import type { NotificationDestination } from "./notification-delivery.js";
import { prepareDeviceInUseGate } from "./notification-device-in-use.js";
import {
  foldNotificationSubtitle,
  renderPushNotificationCopy,
  type NotificationIntent,
} from "./notification-intent.js";
import { notificationTargetSkipReason } from "./notification-target-gate.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import type { SessionViewerPresenceDeclarations } from "./session-viewer-presence.js";
import {
  listCurrentWebPushTargets,
  withCurrentWebPushAuthority,
  webPushTargetClient,
  type CurrentWebPushTarget,
} from "./web-push-authority.js";
import { currentWebPushAgentIcon, prepareWebPushAgentIcon } from "./web-push-avatar.js";

const EVENT_PUSH_TTL_SECONDS = 5 * 60;
const EVENT_PUSH_PREPARATION_CONCURRENCY = 8;
const NEEDS_SUMMARY = Symbol("Web Push needs summary");
const log = createSubsystemLogger("gateway/web-push");

/**
 * The authorized session's title for `labelsSession` intents about exactly one session: its
 * explicit label, else its generated title (display name, then subject), in the order the
 * session list titles it. Never a session key.
 */
export function readNotificationSessionLabel(
  intent: NotificationIntent,
  snapshot: NotificationAuthoritySnapshot,
  projection: Pick<SessionRowProjection, "readCapabilityEntry"> | undefined,
): string | undefined {
  const sessionKey = intent.sessionKeys.length === 1 ? intent.sessionKeys[0] : undefined;
  if (!intent.labelsSession || !sessionKey) {
    return undefined;
  }
  const authorized = snapshot.sessions.get(sessionKey)?.target;
  const resident = authorized
    ? projection?.readCapabilityEntry({
        agentId: authorized.agentId,
        storePath: authorized.storePath,
        key: authorized.canonicalKey,
      })?.entry
    : undefined;
  // Without a resident projection, the authorized facts' own entry is the current one.
  const entry = projection
    ? resident?.sessionId === authorized?.entry.sessionId
      ? resident
      : undefined
    : authorized?.entry;
  return (
    normalizeWebPushDisplayLabel(entry?.label) ??
    normalizeWebPushDisplayLabel(entry?.displayName) ??
    normalizeWebPushDisplayLabel(entry?.subject)
  );
}

/**
 * Sends event intents to offline browsers without expanding live session visibility. With
 * `listClients`, a browser whose page reports the session it shows is decided by the shared
 * attention rules: skipped as `viewing` while it shows the alert's session, and as `present`
 * while it is in front on anything else, where its Control UI shows an in-app banner instead.
 * A browser whose page reports no session is sent as before.
 */
export function createWebPushNotificationDestination(
  getRuntimeConfig: () => OpenClawConfig,
  viewers?: Pick<SessionViewerPresenceDeclarations, "isViewedOnDevice">,
  getSessionRowProjection?: () => Pick<SessionRowProjection, "readCapabilityEntry"> | undefined,
  listClients?: () => Iterable<GatewayClient>,
): NotificationDestination {
  const limitPreparation = pLimit(EVENT_PUSH_PREPARATION_CONCURRENCY);
  const knownPreferences = new WeakMap<
    BoundWebPushSubscription,
    {
      preferences: CurrentWebPushTarget["preferences"];
      isCurrent: () => boolean;
      aliasRevision: number;
    }
  >();
  return {
    deliver(intent: NotificationIntent) {
      let stage = "subscriptions";
      // One decision per subscription considered: an info line and a diagnostic event, with no
      // endpoint, subscription id, copy or session key in either.
      const startedAtMs = Date.now();
      const skipped = new Map<BoundWebPushSubscription, string>();
      const skip = (subscription: BoundWebPushSubscription, reason: string) => {
        if (!skipped.has(subscription)) {
          skipped.set(subscription, reason);
        }
      };
      const sendDurations = new Map<string, number>();
      const delivering = new Map<
        string,
        { subscription: BoundWebPushSubscription; profileId: string | null }
      >();
      // Sent and skipped decisions are info; a failed send is the error line below, once per
      // delivery with its counts.
      const decide = (outcome: "sent" | "skipped" | "failed", reason?: string) => {
        if (outcome === "failed") {
          return;
        }
        log.info("web push decision", {
          category: intent.category,
          decision: outcome,
          ...(reason ? { reason } : {}),
        });
      };
      const finish = (results: WebPushSendResult[]) => {
        const reached = new Set(results.map((result) => result.subscriptionId));
        for (const [subscription, reason] of skipped) {
          if (reached.has(subscription.subscriptionId)) {
            continue;
          }
          decide("skipped", reason);
          recordNotificationDecision({
            transport: "web",
            category: intent.category,
            outcome: "skipped",
            reason,
            startedAtMs,
          });
        }
        void noteAttentionDelivered(
          results.flatMap((result) => {
            const delivered = result.ok ? delivering.get(result.subscriptionId) : undefined;
            return delivered
              ? [
                  {
                    profileId: delivered.profileId,
                    deviceId: delivered.subscription.deviceId,
                    transport: "web" as const,
                    thread: attentionThread(intent),
                    tag: intent.tag,
                  },
                ]
              : [];
          }),
        );
        for (const result of results) {
          const outcome = result.ok ? "sent" : "failed";
          const reason = result.ok ? undefined : "push-error";
          decide(outcome, reason);
          const sendDurationMs = sendDurations.get(result.subscriptionId);
          recordNotificationDecision({
            transport: "web",
            category: intent.category,
            outcome,
            ...(reason ? { reason } : {}),
            startedAtMs,
            ...(sendDurationMs !== undefined ? { sendDurationMs } : {}),
          });
        }
      };
      return (async () => {
        const { agentId, sessionKeys, recipient } = intent;
        const preparingInUseGate = prepareDeviceInUseGate(listClients?.());
        const viewedSessionKey =
          intent.category === "agent-finished" && sessionKeys.length === 1
            ? sessionKeys[0]
            : undefined;
        const isViewed = (subscription: BoundWebPushSubscription) =>
          viewedSessionKey !== undefined &&
          viewers?.isViewedOnDevice(subscription.deviceId, viewedSessionKey) === true;
        const item = attentionItem(intent);
        const lookingAt = (subscription: BoundWebPushSubscription) =>
          listClients
            ? attentionSkipReason(
                deviceAttention(listClients(), subscription.deviceId, item, {
                  sessionReportsOnly: true,
                }),
              )
            : undefined;
        const eventBindings = await getWebPushEventBindings((subscription) => {
          if (isViewed(subscription)) {
            skip(subscription, "present");
            return false;
          }
          const looking = lookingAt(subscription);
          if (looking) {
            skip(subscription, looking);
            return false;
          }
          const known = knownPreferences.get(subscription);
          const preferences =
            known?.aliasRevision === readUserProfileAliasRevision() && known.isCurrent()
              ? known.preferences
              : subscription.devicePreferences;
          if (
            !webPushDeviceCategoryMayNotify(
              preferences,
              intent.category,
              Boolean(subscription.userProfileId),
            )
          ) {
            skip(subscription, "category-off");
            return false;
          }
          if (isWebPushQuietHours(preferences)) {
            skip(subscription, "quiet-hours");
            return false;
          }
          if (!intent.accountWide && !webPushAgentAllowed(preferences, agentId)) {
            skip(subscription, "agent-filtered");
            return false;
          }
          return true;
        });
        if (!eventBindings) {
          finish([]);
          return false;
        }
        const inUseGate = await preparingInUseGate;
        const publish = async (summary?: { value: string | undefined }) => {
          stage = "sender";
          const send = await limitPreparation(prepareWebPushNotificationSender);
          // Carried withdrawals are read here, before the final authority fence, so attaching
          // them at send time is synchronous and no device revoked meanwhile is reached.
          const carried = await limitPreparation(() =>
            prepareCarriedWithdrawals(eventBindings.subscriptions),
          );
          const sender = carried.carry(send);
          stage = "authority";
          const preparedIcon =
            intent.category === "human-mentioned"
              ? undefined
              : await prepareWebPushAgentIcon(getRuntimeConfig(), agentId);
          const preparedName = await prepareNotificationAgentName(intent, getRuntimeConfig());
          return withCurrentWebPushAuthority<typeof NEEDS_SUMMARY | WebPushSendResult[][]>(
            {
              getRuntimeConfig,
              sessionKeys,
              agentId,
              preparePublication: recipient?.prepare,
              eventBindings,
              limitPreparation,
            },
            (authority) => {
              const { cfg } = authority;
              const recipientProfileId = currentNotificationRecipientProfileId(
                intent,
                authority.profile,
              );
              if (recipient && !recipientProfileId) {
                return undefined;
              }
              const path = resolveNotificationPath(intent, cfg);
              if (path === undefined) {
                return undefined;
              }
              const targets = listCurrentWebPushTargets({
                ...authority,
                requiredScopes: intent.requiredScopes,
                ...(intent.visibilityScopes ? { visibilityScopes: intent.visibilityScopes } : {}),
              });
              const agentIcon = currentWebPushAgentIcon(cfg, preparedIcon);
              const agentLabels = readNotificationAgentLabels(intent, cfg, preparedName);
              const aliasRevision = readUserProfileAliasRevision();
              let sessionLabel: { value: string | undefined } | undefined;
              const recipients: Array<{
                preferences: (typeof targets)[number]["preferences"];
                sessionLabel?: string;
                subscription: BoundWebPushSubscription;
                viaOpenClawId: boolean;
              }> = [];
              for (const target of targets) {
                if (recipient && target.userProfileId !== recipientProfileId) {
                  skip(target.subscription, "recipient");
                  continue;
                }
                const { preferences } = target;
                knownPreferences.set(target.subscription, {
                  preferences,
                  isCurrent: authority.preferencesCurrent,
                  aliasRevision,
                });
                const reason = notificationTargetSkipReason({
                  intent,
                  snapshot: authority,
                  client: webPushTargetClient(target),
                  profileId: target.userProfileId,
                  preferences,
                  readProjection: () => getSessionRowProjection?.(),
                  readProfileId: (id) => authority.profile?.readCurrentIdentity(id)?.profileId,
                });
                if (reason) {
                  skip(target.subscription, reason);
                  continue;
                }
                if (isViewed(target.subscription)) {
                  skip(target.subscription, "present");
                  continue;
                }
                const looking = lookingAt(target.subscription);
                if (looking) {
                  skip(target.subscription, looking);
                  continue;
                }
                const notInUse = inUseGate({
                  deviceId: target.subscription.deviceId,
                  profileId: target.userProfileId,
                });
                if (notInUse) {
                  skip(target.subscription, notInUse);
                  continue;
                }
                if (preferences.detailLevel !== "private") {
                  sessionLabel ??= {
                    value: readNotificationSessionLabel(
                      intent,
                      authority,
                      getSessionRowProjection?.(),
                    ),
                  };
                }
                recipients.push({
                  preferences,
                  sessionLabel: sessionLabel?.value,
                  subscription: target.subscription,
                  viaOpenClawId: Boolean(target.principal),
                });
                delivering.set(target.subscription.subscriptionId, {
                  subscription: target.subscription,
                  profileId: target.userProfileId,
                });
              }
              if (
                !summary &&
                intent.readSummary &&
                recipients.some(({ preferences }) => preferences.detailLevel === "detailed") &&
                (!recipient || recipient.isCurrent())
              ) {
                return { start: () => NEEDS_SUMMARY };
              }
              if (recipients.length === 0 || (recipient && !recipient.isCurrent())) {
                return undefined;
              }
              const topic = createHash("sha256")
                .update(intent.tag)
                .digest("base64url")
                .slice(0, 32);
              return {
                start: () => {
                  if (intent.questionPending?.() === false) {
                    return [];
                  }
                  const groups = new Map<
                    string,
                    {
                      title: string;
                      body: string;
                      icon?: string;
                      url: string;
                      subscriptions: BoundWebPushSubscription[];
                    }
                  >();
                  for (const {
                    preferences,
                    sessionLabel: label,
                    subscription,
                    viaOpenClawId,
                  } of recipients) {
                    const copy = foldNotificationSubtitle(
                      renderPushNotificationCopy(
                        intent,
                        preferences.detailLevel,
                        { sessionLabel: label, ...agentLabels },
                        summary?.value,
                      ),
                    );
                    const prefix = preferences.label ? `${preferences.label} · ` : "";
                    const title = `${prefix}${copy.title}`;
                    const body = copy.body;
                    const icon = preferences.detailLevel === "private" ? undefined : agentIcon;
                    const url = resolveControlUiWebPushUrl(cfg, path, viaOpenClawId);
                    const key = JSON.stringify({ title, body, icon, url });
                    const group = groups.get(key) ?? {
                      title,
                      body,
                      icon,
                      url,
                      subscriptions: [],
                    };
                    group.subscriptions.push(subscription);
                    groups.set(key, group);
                  }
                  stage = "delivery";
                  return Promise.all(
                    [...groups.values()].map((group) => {
                      const sendStartedAtMs = Date.now();
                      return sender({
                        subscriptions: group.subscriptions,
                        payload: {
                          title: group.title,
                          body: group.body,
                          ...(group.icon ? { icon: group.icon } : {}),
                          tag: intent.tag,
                          renotify: false,
                          url: group.url,
                          thread: attentionThread(intent),
                          interruption: attentionInterruption(intent.category),
                        },
                        deliveryOptions: {
                          TTL: EVENT_PUSH_TTL_SECONDS,
                          urgency: intent.urgency,
                          topic,
                        },
                      }).then((results) => {
                        const sendDurationMs = Date.now() - sendStartedAtMs;
                        for (const result of results) {
                          sendDurations.set(result.subscriptionId, sendDurationMs);
                        }
                        return results;
                      });
                    }),
                  );
                },
              };
            },
          );
        };
        let groupedResults = await publish();
        if (groupedResults === NEEDS_SUMMARY) {
          groupedResults = await publish({ value: await intent.readSummary?.() });
        }
        if (!groupedResults || groupedResults === NEEDS_SUMMARY) {
          finish([]);
          return false;
        }
        const results = groupedResults.flat();
        finish(results);
        const failed = results.filter((result) => !result.ok).length;
        if (failed > 0) {
          log.error("event Web Push delivery failed", {
            category: intent.category,
            attempted: results.length,
            failed,
          });
        }
        return results.some((result) => result.ok);
      })().catch((error: unknown) => {
        log.error("event Web Push delivery could not complete", {
          category: intent.category,
          stage,
          error: formatErrorMessage(error),
          errorName: readErrorName(error),
          errorCode: extractErrorCode(error),
          stack: error instanceof Error ? error.stack : undefined,
          retry: false,
        });
        return false;
      });
    },
  };
}
