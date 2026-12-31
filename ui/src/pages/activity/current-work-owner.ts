import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createDeferredCore } from "../../../../src/shared/deferred.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { SessionsListResult } from "../../api/types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { createSessionEventRefreshCoordinator } from "../../lib/sessions/event-refresh-coordinator.ts";
import { requestSessionListParams } from "../../lib/sessions/session-requests.ts";
import {
  CURRENT_WORK_CHANGE_LIMIT,
  currentWorkIdentity,
  isOlderCurrentWorkChange,
  readCurrentWorkChanges,
  reconcileCurrentWork,
  type CurrentWorkChange,
} from "./current-work.ts";

/**
 * Now reads every running session, subagents included, apart from History's owner:
 * History's Running section leaves out subagents and background work by design.
 */
export const CURRENT_WORK_REQUEST = {
  source: "activity",
  excludeDock: true,
  rowMode: "compact",
  archived: "all",
  includeGlobal: true,
  includeUnknown: true,
  includeDerivedTitles: true,
  limit: 100,
  activeOnly: true,
} as const;

export type CurrentWorkLoadReason = "query" | "refresh" | "retry" | "authority" | "reconnect";

function sameActiveSnapshot(change: CurrentWorkChange | undefined, identity: string): boolean {
  return Boolean(
    change?.snapshot &&
    !change.isAncestorReference &&
    change.reason !== "delete" &&
    change.hasActiveRun === true &&
    currentWorkIdentity(change) === identity,
  );
}

function isAccessDenied(error: unknown): boolean {
  return error instanceof GatewayRequestError && error.gatewayCode === "FORBIDDEN";
}

/** Owns the Now tab's active-only session list and its live reconciliation. */
export function createCurrentWork(notify: () => void) {
  let currentResult: SessionsListResult | undefined;
  let currentError: string | undefined;
  let forbidden = false;
  let incomplete = false;
  let requestState: "idle" | "deferred" | "loading" | "retrying" = "idle";
  let currentClient: GatewayBrowserClient | null = null;
  let connected = false;
  let pendingRequest:
    | {
        controller: AbortController;
        completion: ReturnType<typeof createDeferredCore<void>>;
        presentation: ReturnType<typeof createDeferredCore<void>>;
      }
    | undefined;
  let read: { promise: Promise<void> } | undefined;
  const pendingChanges: CurrentWorkChange[] = [];
  let changesOverflowed = false;
  const observesPageLifecycle =
    typeof document !== "undefined" && typeof globalThis.addEventListener === "function";
  let pageActive = !observesPageLifecycle || document.visibilityState !== "hidden";
  const eventRefresh = createSessionEventRefreshCoordinator({
    active: pageActive,
    refresh: () => load(currentClient, currentClient !== null, "refresh"),
  });

  function suspendRequests(): void {
    eventRefresh.reset();
    pendingRequest?.presentation.resolve();
    pendingRequest?.controller.abort();
    pendingRequest = undefined;
    requestState = "idle";
    connected = false;
    pendingChanges.length = 0;
    changesOverflowed = false;
  }

  function resetQuery(): void {
    suspendRequests();
    read = undefined;
    incomplete = false;
    currentError = undefined;
    forbidden = false;
    currentClient = null;
    currentResult = undefined;
  }

  const handlePageLifecycle = (event: Event): void => {
    const leaving = event.type === "pagehide";
    const interrupted = pendingRequest !== undefined;
    pageActive = !leaving && document.visibilityState !== "hidden";
    eventRefresh.setActive(pageActive, leaving || interrupted);
  };

  function bufferChanges(changes: readonly CurrentWorkChange[]): void {
    for (const change of changes) {
      if (change.snapshot) {
        const identity = currentWorkIdentity(change);
        if (
          pendingChanges.some(
            (previous) =>
              currentWorkIdentity(previous) === identity &&
              isOlderCurrentWorkChange(change, previous),
          )
        ) {
          continue;
        }
        // Preserve the first receipt and all ordering barriers; only replace a run's tail.
        if (
          sameActiveSnapshot(change, identity) &&
          sameActiveSnapshot(pendingChanges.at(-1), identity) &&
          sameActiveSnapshot(pendingChanges.at(-2), identity)
        ) {
          pendingChanges[pendingChanges.length - 1] = change;
          continue;
        }
      }
      // Overlapping completions and replacement starts must retain their arrival order.
      if (pendingChanges.length < CURRENT_WORK_CHANGE_LIMIT) {
        pendingChanges.push(change);
      } else {
        changesOverflowed = true;
      }
    }
  }

  function invalidate(payload?: unknown): void {
    if (!connected || !currentClient) {
      return;
    }
    const event = asNullableRecord(payload);
    const reason = event?.reason ?? asNullableRecord(event?.session)?.reason;
    if (reason === "sharing" || reason === "profile-identity") {
      // Authority changes supersede reads admitted before the change.
      void load(currentClient, true, "authority");
      return;
    }
    if (forbidden) {
      return;
    }
    const changes = readCurrentWorkChanges(payload);
    if (changes.length) {
      let requiresRefresh = !pendingRequest;
      if (currentResult) {
        const next = reconcileCurrentWork(currentResult, changes, "event");
        requiresRefresh = next.requiresRefresh;
        const nextIncomplete = incomplete || requiresRefresh;
        if (next.result !== currentResult || nextIncomplete !== incomplete) {
          currentResult = next.result;
          incomplete = nextIncomplete;
          notify();
        }
      }
      if (pendingRequest) {
        bufferChanges(changes);
      }
      if (!requiresRefresh && !incomplete && !changesOverflowed) {
        return;
      }
    }
    eventRefresh.schedule();
  }

  function load(
    client: GatewayBrowserClient | null,
    active: boolean,
    reason: CurrentWorkLoadReason = "query",
    available = true,
  ): Promise<void> {
    if (!client || !active) {
      resetQuery();
      notify();
      return Promise.resolve();
    }
    const sameClient = currentClient === client;
    const admits = reason === "retry" || reason === "authority" || reason === "reconnect";
    // Keep a hidden authority catch-up through ordinary Gateway snapshots.
    const deferRead =
      available &&
      !pageActive &&
      (reason === "authority" ||
        reason === "reconnect" ||
        (sameClient && requestState === "deferred" && reason !== "retry"));
    if (!available || deferRead) {
      if (!sameClient) {
        resetQuery();
        currentClient = client;
      } else {
        suspendRequests();
      }
      if (deferRead) {
        connected = true;
        requestState = "deferred";
        forbidden = false;
        eventRefresh.schedule();
      }
      notify();
      return Promise.resolve();
    }
    const wasConnected = connected;
    connected = true;
    if (sameClient && forbidden && wasConnected && !admits) {
      return Promise.resolve();
    }
    if (sameClient && pendingRequest && !admits) {
      if (reason === "refresh") {
        eventRefresh.schedule();
      }
      return pendingRequest.completion.promise;
    }
    if (reason === "query" && sameClient && wasConnected && requestState !== "deferred") {
      return Promise.resolve();
    }
    pendingRequest?.presentation.resolve();
    pendingRequest?.controller.abort();
    eventRefresh.absorb();
    const pending = {
      controller: new AbortController(),
      completion: createDeferredCore(),
      presentation: createDeferredCore(),
    };
    pendingRequest = pending;
    read = pending.presentation;
    // The owner can finish while no view is mounted; a later reader still sees the rejection.
    void read.promise.catch(() => undefined);
    currentClient = client;
    pendingChanges.length = 0;
    changesOverflowed = false;
    requestState = reason === "retry" ? "retrying" : "loading";
    currentError = undefined;
    forbidden = false;
    if (!sameClient) {
      currentResult = undefined;
      incomplete = false;
    }
    notify();
    void requestSessionListParams(client, CURRENT_WORK_REQUEST, () => pendingRequest === pending, {
      signal: pending.controller.signal,
    })
      .then((result) => {
        if (result && pendingRequest === pending) {
          const next = reconcileCurrentWork(result, pendingChanges, "list");
          incomplete = changesOverflowed || next.requiresRefresh;
          if (incomplete) {
            eventRefresh.schedule();
          }
          // Missing membership needs catch-up, but does not invalidate known rows.
          if (!changesOverflowed && next.canPublish) {
            currentResult = next.result;
          }
        }
      })
      .catch((error: unknown) => {
        if (pendingRequest === pending && !pending.controller.signal.aborted) {
          if (isAccessDenied(error)) {
            forbidden = true;
            eventRefresh.absorb();
            currentResult = undefined;
          }
          incomplete = false;
          currentError = formatUiError(error);
          pending.presentation.reject(error);
        }
      })
      .finally(() => {
        if (pendingRequest === pending) {
          pendingRequest = undefined;
          pendingChanges.length = 0;
          requestState = "idle";
          notify();
        }
        pending.completion.resolve();
        pending.presentation.resolve();
      });
    return pending.completion.promise;
  }

  const lifecycleStops = observesPageLifecycle
    ? [
        listen(document, "visibilitychange", handlePageLifecycle),
        listen(globalThis, "pagehide", handlePageLifecycle),
        listen(globalThis, "pageshow", handlePageLifecycle),
      ]
    : [];
  return {
    get read() {
      return read;
    },
    get result() {
      return currentResult;
    },
    get error() {
      return currentError;
    },
    get incomplete() {
      return incomplete;
    },
    get loading() {
      return connected && (requestState !== "idle" || incomplete);
    },
    get retrying() {
      return requestState === "retrying";
    },
    get denied() {
      return forbidden;
    },
    load,
    invalidate,
    dispose() {
      for (const stop of lifecycleStops) {
        stop();
      }
      resetQuery();
    },
  };
}
