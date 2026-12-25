import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { CronRunLogEntry, CronRunsResult } from "../../api/types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { createSessionEventRefreshCoordinator } from "../../lib/sessions/event-refresh-coordinator.ts";
import { historySince, runItemKey, runStartedAt } from "./history.ts";
import type { ActivityTimeFilter } from "./session-activity.ts";

export const HISTORY_RUNS_PAGE_SIZE = 50;
const HISTORY_RUNS_REFRESH_LIMIT = 200;

export type HistoryRunsQuery = {
  time: ActivityTimeFilter;
  query: string;
  agentId: string | null;
};

export type HistoryRunsState = {
  entries?: readonly CronRunLogEntry[];
  /** Runs in the window the Gateway counted for the last page it returned. */
  total?: number;
  complete: boolean;
  loading: boolean;
  loadingMore: boolean;
  holding: boolean;
  error?: string;
};

type ReadKind = "first" | "refresh" | "more";

export function createHistoryRuns(options: {
  schedule: (task: () => Promise<void>) => Promise<unknown>;
  firstScreenDrawn: () => boolean;
  notify: () => void;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  let client: GatewayBrowserClient | null = null;
  let query: HistoryRunsQuery | null = null;
  let queryKey = "";
  let entries: CronRunLogEntry[] | undefined;
  let hasMore = false;
  let nextOffset: number | null = null;
  let total: number | undefined;
  let since: number | null = null;
  // Older pages read the runs that started before this, so runs started after the last first or
  // refresh read cannot shift their offsets. It comes from the Gateway's own times, never this
  // browser's clock.
  let until: number | null = null;
  let error: string | undefined;
  let holding = false;
  let pending: { controller: AbortController; kind: ReadKind } | undefined;
  const observesPage =
    typeof document !== "undefined" && typeof globalThis.addEventListener === "function";
  let pageActive = !observesPage || document.visibilityState !== "hidden";
  const coordinator = createSessionEventRefreshCoordinator({
    active: pageActive,
    refresh: () => read("refresh"),
  });

  const complete = () => !hasMore;

  function retire() {
    pending?.controller.abort();
    pending = undefined;
    coordinator.reset();
  }

  function clear() {
    retire();
    entries = undefined;
    hasMore = false;
    nextOffset = null;
    total = undefined;
    until = null;
    error = undefined;
    holding = false;
  }

  function read(kind: ReadKind): Promise<void> {
    const source = client;
    const current = query;
    if (!source || !current || (kind === "more" && (pending || complete() || until === null))) {
      return Promise.resolve();
    }
    pending?.controller.abort();
    const request = { controller: new AbortController(), kind };
    pending = request;
    if (kind !== "more") {
      since = historySince(current.time, now());
    }
    if (kind === "first") {
      holding = options.firstScreenDrawn();
    }
    const offset = kind === "more" ? (nextOffset ?? entries?.length ?? 0) : 0;
    const window = {
      ...(since === null ? {} : { sinceMs: since }),
      ...(kind === "more" && until !== null ? { untilMs: until } : {}),
    };
    const limit =
      kind === "refresh"
        ? Math.min(
            HISTORY_RUNS_REFRESH_LIMIT,
            Math.max(HISTORY_RUNS_PAGE_SIZE, entries?.length ?? 0),
          )
        : HISTORY_RUNS_PAGE_SIZE;
    options.notify();
    return options
      .schedule(async () => {
        if (pending !== request) {
          return;
        }
        try {
          const result = await source.request<CronRunsResult>(
            "cron.runs",
            {
              view: "summary",
              scope: "all",
              ...(current.agentId ? { agentId: current.agentId } : {}),
              limit,
              offset,
              ...window,
              ...(current.query ? { query: current.query } : {}),
              sortDir: "desc",
            },
            { signal: request.controller.signal },
          );
          if (pending !== request) {
            return;
          }
          if (kind === "more") {
            // A run that finished since the last read moves up and can come back on a later page.
            const seen = new Set((entries ?? []).map(runItemKey));
            entries = [
              ...(entries ?? []),
              ...result.entries.filter((entry) => !seen.has(runItemKey(entry))),
            ];
          } else {
            entries = result.entries;
            // Every run read here started no later than the newest `ts` on the page.
            until = result.entries.length
              ? Math.max(
                  ...result.entries.map((entry) => Math.max(entry.ts, runStartedAt(entry))),
                ) + 1
              : null;
          }
          hasMore = result.hasMore;
          nextOffset = result.nextOffset;
          total = result.total;
          error = undefined;
        } catch (failure) {
          if (pending === request && !request.controller.signal.aborted) {
            error = formatUiError(failure);
          }
        } finally {
          if (pending === request) {
            pending = undefined;
            holding = false;
            options.notify();
          }
        }
      })
      .then(() => undefined);
  }

  const stops = observesPage
    ? [
        listen(document, "visibilitychange", () => {
          pageActive = document.visibilityState !== "hidden";
          coordinator.setActive(pageActive, !pageActive);
        }),
      ]
    : [];

  return {
    get state(): HistoryRunsState {
      return {
        ...(entries ? { entries } : {}),
        ...(total === undefined ? {} : { total }),
        complete: entries !== undefined && complete(),
        loading: pending !== undefined && pending.kind !== "more",
        loadingMore: pending?.kind === "more",
        holding: holding && entries === undefined,
        ...(error ? { error } : {}),
      };
    },
    load(nextClient: GatewayBrowserClient | null, nextQuery: HistoryRunsQuery | null) {
      if (!nextClient || !nextQuery) {
        if (client || query) {
          clear();
          client = null;
          query = null;
          queryKey = "";
          options.notify();
        }
        return Promise.resolve();
      }
      const nextKey = JSON.stringify(nextQuery);
      if (nextClient === client && nextKey === queryKey) {
        return Promise.resolve();
      }
      clear();
      client = nextClient;
      query = nextQuery;
      queryKey = nextKey;
      return read("first");
    },
    loadMore() {
      return read("more");
    },
    retry() {
      return read(entries ? "refresh" : "first");
    },
    invalidate() {
      if (client && query) {
        coordinator.schedule();
      }
    },
    dispose() {
      for (const stop of stops) {
        stop();
      }
      clear();
      client = null;
      query = null;
    },
  };
}
