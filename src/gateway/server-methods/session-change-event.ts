import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessageWithCode } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import {
  onSessionIdentityMutation,
  type SessionIdentityMutation,
} from "../../sessions/session-lifecycle-events.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { runOutsideAsyncWorkScope } from "../../shared/async-work-scope.js";
import { bumpGatewayAccessRevision } from "../gateway-access-revision.js";
import { hasSessionChangeReceivers } from "../session-change-receivers.js";
import { buildGatewaySessionSnapshot } from "../session-event-payload.js";
import {
  drainSessionEventPublications,
  sessionEventPublicationRows,
} from "../session-event-prepared-row.js";
import { prepareSessionEventProjection } from "../session-event-projection.js";
import {
  resolvePrivateSessionEventBroadcastScope,
  resolveSessionEventAgentScope,
  type SessionEventAgentScope,
} from "../session-request-agent.js";
import type { SessionRowReadView } from "../session-row-prepared-read.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { identity, type Row } from "../session-row-projection-record.js";
import { resolveSessionStoreKey } from "../session-store-key.js";
import {
  resolveSessionSubscriptionKey,
  resolveSessionSubscriptionKeys,
} from "../session-subscription-keys.js";
import { SESSION_TRANSCRIPT_CHANGE_REASONS } from "../session-transcript-change-reasons.js";
import { resolveVisibleActiveSessionRunState } from "./session-active-runs.js";
import type { GatewayRequestContext } from "./types.js";

type SessionChangedPayload = {
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
  reason: string;
  compacted?: boolean;
  catalogChanged?: true;
};

type SessionChangeContext = Pick<
  GatewayRequestContext,
  | "broadcastToConnIds"
  | "getRuntimeConfig"
  | "resolveGatewayContext"
  | "sessionRowProjectionOwner"
  | "getSessionEventSubscriberConnIds"
  | "getSessionMessageSubscriberConnIds"
  | "workerSessionPlacementService"
  | "mentionInbox"
>;

type SessionChange = {
  payload: SessionChangedPayload;
  scope: SessionEventAgentScope | null;
  /** Lifecycle revision of the pending entry when this notice arrived. */
  lifecycleRevision?: number;
  /** The row a settlement announced, captured when it arrived. */
  row?: Row;
  /** True once a lifecycle change committed after this notice arrived. */
  superseded?: () => boolean;
};

type SessionChangeOwner = {
  pending: Map<string, PendingSessionChange>;
  registerStop?: () => () => void;
  unregister?: () => void;
};

type PendingSessionChange = {
  context: SessionChangeContext;
  owner: SessionChangeOwner;
  key: string;
  latest?: SessionChange;
  /** A settlement that a newer row-only notice displaced before publication. */
  settlement?: SessionChange;
  /** Counts reset, delete and new notices, so an in-flight settlement can see it was superseded. */
  lifecycleRevision: number;
  catalogChanged: boolean;
  due: boolean;
  firstDeferredAt?: number;
  timer: ReturnType<typeof setTimeout> | null;
  work?: Promise<void>;
};

const SESSION_LIFECYCLE_REASONS: ReadonlySet<string> = new Set(["reset", "delete", "new"]);
const SESSIONS_CHANGED_DEBOUNCE_MS = 100;
const SESSIONS_CHANGED_MAX_WAIT_MS = 500;
const log = createSubsystemLogger("gateway/session-events");
const sessionChangeOwners = new WeakMap<object, SessionChangeOwner>();
const pendingSessionChanges = new Set<PendingSessionChange>();
let stopCommittedLifecycleWatch: (() => void) | undefined;

function supersedeCommittedLifecycle(mutation: SessionIdentityMutation): void {
  const sessionKeys =
    mutation.kind === "delete"
      ? mutation.previous.sessionKeys
      : [...mutation.previous.sessionKeys, ...mutation.current.sessionKeys];
  const scope: SessionEventAgentScope = [mutation.agentId, mutation.agentId, undefined];
  for (const pending of pendingSessionChanges) {
    const cfg = pending.context.getRuntimeConfig();
    if (
      sessionKeys.some(
        (sessionKey) =>
          sessionChangeKey(cfg, { sessionKey, reason: mutation.kind }, scope) === pending.key,
      )
    ) {
      pending.settlement = undefined;
      pending.lifecycleRevision += 1;
    }
  }
}

function ownerFor(context: object): SessionChangeOwner {
  let owner = sessionChangeOwners.get(context);
  if (!owner) {
    owner = { pending: new Map() };
    sessionChangeOwners.set(context, owner);
  }
  return owner;
}

function registerPendingLifetime(owner: SessionChangeOwner): void {
  owner.unregister ??= owner.registerStop?.();
}

/** The Gateway sidecar owner admits late work until its existing shutdown seal. */
export function attachSessionChangeEventLifetime(
  context: object,
  registerStop: () => () => void,
): void {
  const owner = ownerFor(context);
  owner.registerStop = registerStop;
  if (owner.pending.size > 0) {
    registerPendingLifetime(owner);
  }
}

function sessionChangeKey(
  cfg: OpenClawConfig,
  payload: SessionChangedPayload,
  scope: SessionEventAgentScope | null,
) {
  const routingAgentId = scope?.[1];
  const key =
    payload.sessionKey && routingAgentId
      ? resolveSessionStoreKey({
          cfg,
          sessionKey: payload.sessionKey,
          storeAgentId: routingAgentId,
        })
      : (payload.sessionKey ?? "");
  return `${routingAgentId ?? payload.agentId ?? ""}\0${key}`;
}

function snapshotTarget(payload: SessionChangedPayload, scope: SessionEventAgentScope | null) {
  return payload.reason !== "delete" &&
    payload.sessionKey &&
    scope?.[1] &&
    (scope[0] || scope[2] || parseAgentSessionKey(payload.sessionKey))
    ? { key: payload.sessionKey, agentId: scope[1] }
    : undefined;
}

// A kept settlement is published only against the physical row it announced: the same
// generation at the same agent, store and key, so a store switch or a replaced row drops it.
function holdsSettledRow(change: SessionChange, read: SessionRowReadView | undefined) {
  const query = snapshotTarget(change.payload, change.scope);
  const described = change.row && query ? read?.describe(query, change.row) : undefined;
  return Boolean(described && change.row && identity(described) === identity(change.row));
}

function resolveSessionDrain(
  context: SessionChangeContext,
  payload: SessionChangedPayload,
  scope: SessionEventAgentScope | null,
  eventReceivers: ReadonlySet<string>,
): { connIds: ReadonlySet<string>; subscriptionKey: string } | undefined {
  if (!payload.sessionKey || !scope?.[1] || !SESSION_LIFECYCLE_REASONS.has(payload.reason)) {
    return undefined;
  }
  const key = resolveSessionStoreKey({
    cfg: context.getRuntimeConfig(),
    sessionKey: payload.sessionKey,
    storeAgentId: scope[1],
  });
  const subscriptionKey = resolveSessionSubscriptionKey(key, scope[1]);
  const messageReceivers = context.getSessionMessageSubscriberConnIds?.(subscriptionKey);
  return {
    connIds: new Set([...eventReceivers, ...(messageReceivers ?? [])]),
    subscriptionKey,
  };
}

function broadcastSessionsChanged(
  context: SessionChangeContext,
  payload: SessionChangedPayload,
  scope: SessionEventAgentScope | null,
  mode: "caller-prepared" | "snapshot-or-invalidate" | "invalidate",
  read?: SessionRowReadView,
): void {
  if (scope === null) {
    return;
  }
  const connIds = context.getSessionEventSubscriberConnIds();
  const [eventAgentId, routingAgentId, compatibilityOwnerAgentId] = scope;
  const routingOptions = {
    ...(routingAgentId ? { agentId: routingAgentId } : {}),
    dropIfSlow: true,
  };
  const eventPayload = {
    ...payload,
    ...(eventAgentId ? { agentId: eventAgentId } : {}),
    ts: Date.now(),
  };
  const drain = resolveSessionDrain(context, payload, scope, connIds);
  if (drain && drain.connIds.size > 0) {
    // Publish in row order; a slow recipient must reconnect instead of missing eviction.
    context.broadcastToConnIds(
      "socket.drain",
      { ...eventPayload, agentId: routingAgentId },
      drain.connIds,
      {
        ...routingOptions,
        sessionKeys: [drain.subscriptionKey],
        dropIfSlow: false,
      },
    );
  }
  if (!hasSessionChangeReceivers(connIds)) {
    return;
  }
  const broadcastInvalidation = () => {
    // Native plugins need the keyed notice, but a keyed WebSocket payload would
    // ask recipient projection to read the unavailable row again.
    if (payload.sessionKey) {
      context.broadcastToConnIds(
        "sessions.changed",
        {
          ...eventPayload,
          ...(routingAgentId
            ? {
                sessionKey: resolveSessionStoreKey({
                  cfg: context.getRuntimeConfig(),
                  sessionKey: payload.sessionKey,
                  storeAgentId: routingAgentId,
                }),
                agentId: routingAgentId,
              }
            : {}),
        },
        new Set<string>(),
        routingOptions,
      );
    }
    context.broadcastToConnIds(
      "sessions.changed",
      {
        reason: "update",
        ...(routingAgentId ? { agentId: routingAgentId } : {}),
        ...(payload.catalogChanged ? { catalogChanged: true } : {}),
        ts: eventPayload.ts,
      },
      connIds,
      routingOptions,
    );
  };
  if (mode === "invalidate") {
    broadcastInvalidation();
    return;
  }
  const projection = getSessionRowProjection(context);
  const broadcastOptions = {
    ...routingOptions,
    sessionEventSubscriptionKeys:
      payload.sessionKey && routingAgentId
        ? resolveSessionSubscriptionKeys(
            payload.sessionKey,
            routingAgentId,
            compatibilityOwnerAgentId,
          )
        : [],
    ...resolvePrivateSessionEventBroadcastScope(payload.sessionKey, scope),
    ...(read && projection
      ? { prepareSessionProjection: prepareSessionEventProjection(projection, read) }
      : {}),
  };
  // A deletion describes the removed generation, never the row now occupying its key.
  const query = snapshotTarget(payload, scope);
  if (!query) {
    context.broadcastToConnIds("sessions.changed", eventPayload, connIds, broadcastOptions);
    return;
  }
  let preparedRow: ReturnType<SessionRowReadView["describe"]>;
  let currentRow: ReturnType<SessionRowReadView["present"]> | undefined;
  try {
    preparedRow = read ? read.describe(query) : projection?.describe(query);
    currentRow = preparedRow
      ? read
        ? read.present(preparedRow)
        : projection?.present(preparedRow)
      : undefined;
  } catch (error) {
    if (mode === "caller-prepared") {
      throw error;
    }
    log.warn("Session change preparation failed", { error: formatErrorMessageWithCode(error) });
    broadcastInvalidation();
    return;
  }
  const sessionRow =
    payload.sessionId && payload.sessionId !== currentRow?.sessionId ? null : currentRow;
  const activeRunState =
    sessionRow && preparedRow && (sessionRow.key !== "global" || routingAgentId !== undefined)
      ? resolveVisibleActiveSessionRunState({
          storePath: preparedRow.storeTarget.storePath,
          resolveGatewayContext: context.resolveGatewayContext,
          requestedKey: payload.sessionKey ?? sessionRow.key,
          canonicalKey: sessionRow.key,
          sessionId: sessionRow.sessionId,
          agentId: routingAgentId,
          defaultAgentId: compatibilityOwnerAgentId,
          projectedAgentRunIndex: projection?.state.rowContext.projectedAgentRuns,
          physicalPaths: read?.physicalPaths ?? projection?.physicalPaths,
        })
      : null;
  context.broadcastToConnIds(
    "sessions.changed",
    {
      ...eventPayload,
      ...(sessionRow
        ? {
            ...buildGatewaySessionSnapshot({
              sessionRow,
              agentId: eventAgentId,
              activeRunState,
              // A send publication is the producer's current running fact; a queued
              // source must not downgrade it using an older preparation phase.
              status: payload.reason === "send" ? "running" : undefined,
            }),
            ...(context.workerSessionPlacementService
              ? {
                  placement: sessionRow.placement ?? null,
                  placementMove: sessionRow.placementMove ?? null,
                }
              : {}),
          }
        : {}),
    },
    connIds,
    {
      ...broadcastOptions,
      ...(sessionRow?.key ? { sessionKeys: [sessionRow.key] } : {}),
    },
  );
}

function releasePendingSessionChange(pending: PendingSessionChange): void {
  pendingSessionChanges.delete(pending);
  if (pendingSessionChanges.size === 0) {
    stopCommittedLifecycleWatch?.();
    stopCommittedLifecycleWatch = undefined;
  }
  pending.owner.pending.delete(pending.key);
  if (pending.owner.pending.size === 0) {
    pending.owner.unregister?.();
    pending.owner.unregister = undefined;
  }
}

async function publishSessionChange(
  context: SessionChangeContext,
  change: SessionChange,
  settlement?: SessionChange,
) {
  const { payload, scope } = change;
  const projection = getSessionRowProjection(context);
  const query = snapshotTarget(payload, scope);
  let publicationStarted = false;
  const broadcast = (read?: SessionRowReadView) => {
    publicationStarted = true;
    // The kept settlement and the notice that displaced it share one prepared row view.
    if (settlement && !settlement.superseded?.() && holdsSettledRow(settlement, read)) {
      broadcastSessionsChanged(
        context,
        settlement.payload,
        settlement.scope,
        "snapshot-or-invalidate",
        read,
      );
    }
    broadcastSessionsChanged(context, payload, scope, "snapshot-or-invalidate", read);
  };
  try {
    if (query && projection) {
      await sessionEventPublicationRows(projection).withPreparedExactRows(
        () => [query],
        broadcast,
        { includeAncestors: true },
      );
    } else {
      broadcast();
    }
  } catch (error) {
    if (publicationStarted) {
      throw error;
    }
    log.warn("Session change preparation failed", { error: formatErrorMessageWithCode(error) });
    broadcastSessionsChanged(context, payload, scope, "invalidate");
  }
}

function takePendingSessionChange(
  pending: PendingSessionChange,
): { change: SessionChange; settlement?: SessionChange } | undefined {
  const { settlement, latest } = pending;
  pending.settlement = undefined;
  pending.latest = undefined;
  if (!latest) {
    return undefined;
  }
  if (!settlement || SESSION_TRANSCRIPT_CHANGE_REASONS.has(latest.payload.reason)) {
    return { change: latest };
  }
  // A reset committed since this settlement arrived clears the turn it announced.
  const revision = settlement.lifecycleRevision;
  return {
    change: latest,
    settlement: { ...settlement, superseded: () => pending.lifecycleRevision !== revision },
  };
}

function startPendingSessionChange(pending: PendingSessionChange, leading?: SessionChange): void {
  if (pending.work) {
    return;
  }
  // The sidecar drain owns publication after the emitting request has completed.
  pending.work = runOutsideAsyncWorkScope(async () => {
    await Promise.resolve();
    if (leading) {
      await publishSessionChange(pending.context, leading);
    }
    while (pending.due) {
      const next = takePendingSessionChange(pending);
      if (next) {
        await publishSessionChange(pending.context, next.change, next.settlement);
      } else {
        break;
      }
    }
  })
    .catch((error: unknown) => {
      log.warn("Session change publication failed", { error: formatErrorMessageWithCode(error) });
    })
    .then(() => {
      pending.work = undefined;
      if (pending.due && pending.latest) {
        startPendingSessionChange(pending);
      } else if (!pending.timer) {
        releasePendingSessionChange(pending);
      }
    });
}

function finishPendingSessionChange(pending: PendingSessionChange): void {
  if (pending.timer) {
    clearTimeout(pending.timer);
    pending.timer = null;
  }
  pending.due = true;
  if (pending.latest) {
    startPendingSessionChange(pending);
  } else if (!pending.work) {
    releasePendingSessionChange(pending);
  }
}

/** Flush timers and join publications, including work admitted during the drain. */
export async function flushPendingSessionsChangedEvents(context?: object): Promise<void> {
  for (;;) {
    const pending = [...pendingSessionChanges].filter(
      (entry) => !context || entry.context === context,
    );
    if (!pending.length) {
      return;
    }
    pending.forEach(finishPendingSessionChange);
    await Promise.all(pending.flatMap((entry) => (entry.work ? [entry.work] : [])));
    const projections = new Set(
      pending.flatMap((entry) => getSessionRowProjection(entry.context) ?? []),
    );
    await Promise.all([...projections].map(drainSessionEventPublications));
  }
}

export function emitSessionsChanged(
  context: SessionChangeContext,
  payload: SessionChangedPayload,
  options: {
    accessChanged?: boolean;
    /** The producer changed liveness only; durable owners publish their own row facts. */
    rowScope?: "runtime";
    preparedPublication?: boolean;
    sessionRows?: SessionRowReadView;
    catalogOnly?: boolean;
  } = {},
): void {
  // Catalog absorption changes no session facts. Rename/delete callers retain
  // normal invalidation because their sweeps can have committed member changes.
  const catalogOnly = options.catalogOnly && payload.reason === "groups" && !payload.sessionKey;
  if (!options.preparedPublication && !catalogOnly) {
    sessionChanges.emit(
      payload.sessionKey
        ? {
            sessionKey: payload.sessionKey,
            ...(payload.agentId ? { agentId: payload.agentId } : {}),
            ...(options.rowScope
              ? { scope: options.rowScope, facts: { kind: "unchanged" as const } }
              : {}),
          }
        : { all: true, scope: "sessions" },
    );
  }
  // Only a committed producer may certify unchanged access; unknown changes stay conservative.
  if (!catalogOnly && options.accessChanged !== false) {
    bumpGatewayAccessRevision();
  }
  if (!catalogOnly && options.rowScope !== "runtime") {
    // Inbox subscriptions are independent of session-list subscriptions, including a closed sidebar.
    void context.mentionInbox?.invalidateAsync(payload.sessionKey);
  }
  const connIds = context.getSessionEventSubscriberConnIds();
  // Lightweight contexts without either kind of listener need no routing config.
  if (!hasSessionChangeReceivers(connIds) && !context.getSessionMessageSubscriberConnIds) {
    return;
  }
  const cfg = context.getRuntimeConfig();
  const scope: SessionEventAgentScope | null = payload.sessionKey
    ? resolveSessionEventAgentScope(cfg, payload.sessionKey, payload.agentId)
    : [payload.agentId, payload.agentId, undefined];
  if (
    !hasSessionChangeReceivers(connIds) &&
    !resolveSessionDrain(context, payload, scope, connIds)?.connIds.size
  ) {
    return;
  }
  if (options.preparedPublication && payload.sessionKey) {
    return broadcastSessionsChanged(
      context,
      payload,
      scope,
      "caller-prepared",
      options.sessionRows,
    );
  }
  const publicationKey = sessionChangeKey(cfg, payload, scope);
  const owner = ownerFor(context);
  const pending = owner.pending.get(publicationKey);
  if (pending) {
    pending.catalogChanged ||= payload.catalogChanged === true;
    const latestPayload = {
      ...payload,
      ...(pending.catalogChanged ? { catalogChanged: true as const } : {}),
    };
    if (SESSION_LIFECYCLE_REASONS.has(payload.reason)) {
      // A reset, delete or new session supersedes the turn the settlement announced.
      pending.settlement = undefined;
      pending.lifecycleRevision += 1;
    } else if (
      pending.latest?.payload.reason === "agent.input.settled" &&
      pending.latest.lifecycleRevision === pending.lifecycleRevision &&
      pending.latest.row !== undefined
    ) {
      // Keep the settlement until a notice that makes clients reread actually goes out;
      // a row-only notice published alone would hide it. One from before a committed
      // reset is not kept.
      pending.settlement = pending.latest;
    }
    // Notifications are best effort: rapid delete/recreate cycles coalesce to the latest row.
    const settledQuery =
      payload.reason === "agent.input.settled" ? snapshotTarget(payload, scope) : undefined;
    const row = settledQuery ? getSessionRowProjection(context)?.capture(settledQuery) : undefined;
    pending.latest = {
      payload: latestPayload,
      scope,
      lifecycleRevision: pending.lifecycleRevision,
      ...(row ? { row } : {}),
    };
    if (pending.due) {
      startPendingSessionChange(pending);
      return;
    }
    pending.firstDeferredAt ??= Date.now();
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    const maxWaitRemaining = pending.firstDeferredAt + SESSIONS_CHANGED_MAX_WAIT_MS - Date.now();
    pending.timer = setTimeout(
      () => finishPendingSessionChange(pending),
      Math.max(0, Math.min(SESSIONS_CHANGED_DEBOUNCE_MS, maxWaitRemaining)),
    ).unref();
    return;
  }
  try {
    registerPendingLifetime(owner);
  } catch (error) {
    log.warn("Session change was not admitted", { error: formatErrorMessageWithCode(error) });
    return;
  }
  const next: PendingSessionChange = {
    context,
    owner,
    key: publicationKey,
    lifecycleRevision: 0,
    catalogChanged: payload.catalogChanged === true,
    due: false,
    timer: null,
  };
  owner.pending.set(publicationKey, next);
  pendingSessionChanges.add(next);
  stopCommittedLifecycleWatch ??= onSessionIdentityMutation(supersedeCommittedLifecycle);
  next.timer = setTimeout(
    () => finishPendingSessionChange(next),
    SESSIONS_CHANGED_DEBOUNCE_MS,
  ).unref();
  startPendingSessionChange(next, { payload, scope });
}

/** Naming changes runtime presentation without changing access or stored session facts. */
export function emitSessionTitleChanged(
  context: SessionChangeContext,
  target: { sessionKey: string; sessionId?: string; agentId: string },
): void {
  try {
    emitSessionsChanged(
      context,
      { ...target, reason: "chat.title" },
      { accessChanged: false, rowScope: "runtime" },
    );
    // Title completion follows a metadata commit even though naming state is runtime-only.
    void context.mentionInbox?.invalidateAsync(target.sessionKey);
  } catch (error) {
    log.warn("Session title state publication failed", {
      error: formatErrorMessageWithCode(error),
    });
  }
}
