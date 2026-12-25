import {
  createDeferred,
  createMemo,
  createSignal,
  Errored,
  For,
  isPending,
  latest,
  Loading,
  onSettled,
  Show,
} from "solid-js";
import type { CronCompactJob, GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { IpLocation } from "../../components/ip-location.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { SettingsStatus, SettingsSegmented } from "../../components/solid/settings-ui.tsx";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { formatUiError } from "../../lib/format-error.ts";
import "../../components/solid/viewer-facepile.tsx";
import { formatTimeAgo } from "../../lib/format.ts";
import { projectPresenceConnections } from "../../lib/presence-connections.ts";
import {
  presenceViewerActivity,
  presenceActivityLabel,
  presenceViewerLabel,
  type PresenceViewer,
} from "../../lib/presence-users.ts";
import { registerEnglishCatalog, getLocale, t } from "../../lib/reactive/i18n.ts";
import { createKeyedListMotion } from "../../lib/reactive/keyed-list-motion.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import { HistoryRunRow } from "./history-run-row.tsx";
import type { HistoryRunsState } from "./history-runs.ts";
import {
  groupHistoryDays,
  HISTORY_KINDS,
  historyRunBuckets,
  mergeHistory,
  sessionOutcome,
  type HistoryDay,
  type HistoryItem,
  type HistoryKind,
} from "./history.ts";
import { PeopleControl } from "./session-activity-people.tsx";
import { renderSessionActivityPulse as SessionActivityPulse } from "./session-activity-pulse.tsx";
import { SessionLinkView } from "./session-activity-row.tsx";
import {
  ACTIVITY_TIME_FILTERS,
  TIME_LABELS,
  projectSessionActivity,
  resolveViewingNow,
  type SessionActivityFilters,
} from "./session-activity.ts";

registerEnglishCatalog(registerActivityEnglish);

export type SessionActivityViewProps = {
  expandedAutomationDays: ReadonlySet<string>;
  filters: SessionActivityFilters;
  searchInputValue: string;
  presenceViewers: readonly PresenceViewer[];
  presentationRevision?: number;
  result?: SessionsListResult;
  runs?: HistoryRunsState;
  jobs?: ReadonlyMap<string, CronCompactJob>;
  waitingSessionKeys?: ReadonlySet<string>;
  onLoadMoreRuns?: () => void;
  onRunsRetry?: () => void;
  read?: { promise: Promise<void> };
  loading: boolean;
  retrying: boolean;
  error?: string;
  onRetry: () => void;
  onAutomationDayToggle: (dayKey: string) => void;
  onFiltersChange: (filters: SessionActivityFilters) => void;
  onSummaryRetry?: (row: GatewaySessionRow) => void;
};

function dayLabel(timestamp: number | null, now = Date.now()): string {
  getLocale();
  if (timestamp === null) {
    return t("activityFeed.unknownDate");
  }
  const current = new Date(now);
  const today = new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime();
  const yesterdayDate = new Date(today);
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  if (timestamp === today) {
    return t("activityFeed.today");
  }
  if (timestamp === yesterdayDate.getTime()) {
    return t("activityFeed.yesterday");
  }
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(timestamp);
}

const KIND_LABELS: Record<HistoryKind, string> = {
  all: "activity.history.kind.all",
  conversations: "activity.history.kind.conversations",
  runs: "activity.history.kind.runs",
};
const NO_WAITING: ReadonlySet<string> = new Set();

function HistoryItemView(props: {
  view: SessionActivityViewProps;
  item: HistoryItem;
  elementRef?: (key: string) => (element: HTMLDivElement) => void;
}) {
  return (
    <>
      {props.item.type === "run" ? (
        <HistoryRunRow
          entry={props.item.entry}
          job={props.view.jobs?.get(props.item.entry.jobId)}
          jobMissing={props.view.jobs !== undefined && !props.view.jobs.has(props.item.entry.jobId)}
          elementRef={props.elementRef}
          presentationRevision={props.view.presentationRevision}
        />
      ) : (
        <SessionLinkView
          row={props.item.row}
          elementRef={props.elementRef}
          source="conversation"
          outcome={sessionOutcome(props.item.row, props.view.waitingSessionKeys ?? NO_WAITING)}
          onSummaryRetry={props.view.onSummaryRetry}
          presentationRevision={props.view.presentationRevision}
        />
      )}
    </>
  );
}

function DaySessions(props: { view: SessionActivityViewProps; scope: string; day: HistoryDay }) {
  // GatewaySessionRow.hasAutomation records the enabled cron job binding; titles and keys do not.
  const automation = createMemo(() =>
    props.view.filters.query || props.view.filters.personId
      ? []
      : props.day.items.flatMap((item) =>
          item.type === "session" && item.row.hasAutomation === true ? [item.row] : [],
        ),
  );
  const grouped = () => automation().length >= 2;
  const regular = createMemo(() =>
    grouped()
      ? props.day.items.filter((item) => item.type !== "session" || item.row.hasAutomation !== true)
      : props.day.items,
  );
  const motion = createKeyedListMotion({
    ids: () => regular().map((item) => item.key),
    scope: () => props.scope,
    active: () => true,
    ready: () => Boolean(props.view.result),
  });
  return (
    <div class="activity-feed__sessions" ref={motion.shell}>
      <div ref={motion.content}>
        <For each={regular()} keyed={(item) => item.key}>
          {(item) => <HistoryItemView view={props.view} item={item()} elementRef={motion.row} />}
        </For>
        {grouped() ? (
          <>
            <button
              type="button"
              class="activity-feed__session activity-feed__automation-group"
              data-activity-automation-group={props.day.key}
              aria-expanded={
                props.view.expandedAutomationDays.has(props.day.key) ? "true" : "false"
              }
              onClick={() => props.view.onAutomationDayToggle(props.day.key)}
            >
              <span class="activity-feed__automation-group-icon" aria-hidden="true">
                <Icon name="clock" />
              </span>
              <span>
                {t("activityFeed.automationGroup", { count: String(automation().length) })}
              </span>
              <span class="activity-feed__automation-group-chevron" aria-hidden="true">
                <Icon name="chevronRight" />
              </span>
            </button>
            {props.view.expandedAutomationDays.has(props.day.key) ? (
              <For each={automation()} keyed={(row) => row.key}>
                {(row) => (
                  <SessionLinkView
                    row={row()}
                    source="conversation"
                    outcome={sessionOutcome(row(), props.view.waitingSessionKeys ?? NO_WAITING)}
                    onSummaryRetry={props.view.onSummaryRetry}
                    presentationRevision={props.view.presentationRevision}
                  />
                )}
              </For>
            ) : undefined}
          </>
        ) : undefined}
      </div>
    </div>
  );
}

function IdentityHeader(props: {
  identity: PresenceViewer;
  rows: readonly GatewaySessionRow[];
  presentationRevision?: number;
}) {
  const entries = createMemo(() => props.identity.entries ?? []);
  const online = () => entries().length > 0;
  const activity = createMemo(() => {
    void props.presentationRevision;
    return presenceViewerActivity(props.identity);
  });
  const status = () => {
    getLocale();
    return online() ? presenceActivityLabel(activity()) : t("activityFeed.offline");
  };
  const connections = createMemo(() => {
    getLocale();
    return projectPresenceConnections(entries());
  });
  const viewing = createMemo(() => resolveViewingNow(props.identity, props.rows));
  return (
    <section class="activity-feed__identity" data-activity-identity={props.identity.id}>
      <div class="activity-feed__identity-main">
        <openclaw-viewer-avatar
          prop:identity={{ type: "profile", id: props.identity.id }}
          prop:user={props.identity}
          prop:markAsViewer={false}
          variant="profile"
        />
        <div class="activity-feed__identity-copy">
          <h2>{presenceViewerLabel(props.identity)}</h2>
          {props.identity.email ? <p>{props.identity.email}</p> : undefined}
        </div>
        <SettingsStatus
          kind={
            online() && activity() !== "unknown" ? (activity() === "idle" ? "warn" : "ok") : "muted"
          }
          label={status()}
        />
      </div>
      {connections().descriptions.length ? (
        <div class="activity-feed__connection-summary">
          <For each={connections().descriptions}>{(description) => <span>{description}</span>}</For>
        </div>
      ) : undefined}
      <div class="activity-feed__viewing">
        <h3>{t("activityFeed.viewingNow")}</h3>
        {viewing().length > 0 ? (
          <div class="activity-feed__viewing-list">
            <For each={viewing()} keyed={(row) => row.key}>
              {(row) => (
                <SessionLinkView row={row()} presentationRevision={props.presentationRevision} />
              )}
            </For>
          </div>
        ) : (
          <p class="activity-feed__empty-note">{t("activityFeed.notViewing")}</p>
        )}
      </div>
      {entries().length ? (
        <details class="activity-feed__connection-details">
          <summary>
            {t("activityFeed.connectionDetails", { count: String(entries().length) })}
          </summary>
          <div class="activity-feed__connections">
            <For each={connections().groups} keyed={false}>
              {(group) => (
                <div class="activity-feed__connection">
                  <strong>
                    {group().description ||
                      group().entry.host ||
                      t("activityFeed.unknownConnection")}
                  </strong>
                  <span>
                    {t(
                      group().count === 1
                        ? "activityFeed.connectionOne"
                        : "activityFeed.connectionMany",
                      { count: String(group().count) },
                    )}
                  </span>
                  <span>
                    {[
                      group().entry.host,
                      group().entry.platform,
                      group().entry.ip,
                      group().entry.timeZone,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  {group().entry.ip ? <IpLocation ip={group().entry.ip} /> : undefined}
                  {group().entry.lastInputSeconds !== undefined ? (
                    <span>
                      {t("activityFeed.lastInput", {
                        time: formatTimeAgo(group().entry.lastInputSeconds! * 1000, {
                          suffix: false,
                        }),
                      })}
                    </span>
                  ) : undefined}
                </div>
              )}
            </For>
          </div>
        </details>
      ) : undefined}
    </section>
  );
}

function renderActivityLoading() {
  return (
    <section class="activity-feed__loading" aria-busy="true">
      <span class="sr-only" role="status">
        {t("common.loading")}
      </span>
      <div class="skeleton activity-pulse activity-pulse--loading" aria-hidden="true" />
      <div class="activity-feed__sessions" aria-hidden="true">
        {Array.from({ length: 4 }, () => (
          <div class="activity-feed__session-row">
            <div class="activity-feed__session">
              <span class="skeleton activity-feed__loading-avatar" />
              <div class="activity-feed__session-main">
                <div class="skeleton skeleton-line skeleton-line--medium" />
                <div class="skeleton skeleton-line activity-feed__loading-meta" />
              </div>
            </div>
            <div class="activity-feed__recap activity-feed__recap-skeleton">
              <div class="skeleton skeleton-line skeleton-line--long" />
              <div class="skeleton skeleton-line skeleton-line--medium" />
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

export function renderSessionActivityView(props: SessionActivityViewProps) {
  const request = createMemo(() => props.read);
  // Keep accepted rows and scope changes live while their next read settles.
  const read = createDeferred(() => request()?.promise);
  const projection = createMemo(() => projectSessionActivity(props.result));
  const timeline = createMemo(() => {
    const sessions = projection();
    const items = mergeHistory({
      kind: props.filters.kind,
      sessions: sessions.sessions,
      sessionsComplete: sessions.matchedCount <= sessions.sessions.length,
      runs: props.runs?.entries ?? [],
      runsComplete: props.runs?.complete ?? true,
      since: props.runs?.since ?? null,
    });
    return { items, days: groupHistoryDays(items) };
  });
  const listedRuns = createMemo(() => {
    const since = props.runs?.since ?? null;
    return (props.runs?.entries ?? []).filter((entry) => since === null || entry.ts >= since);
  });
  const pulseRuns = createMemo(() => {
    const pulse = props.result?.activityPulse;
    return pulse && props.runs?.entries && props.filters.kind !== "conversations"
      ? {
          buckets: historyRunBuckets(pulse, props.filters.time, listedRuns()),
          count: listedRuns().length,
          complete: props.runs.complete,
        }
      : undefined;
  });
  const holding = () => props.runs?.holding === true;
  const scope = createMemo(() =>
    JSON.stringify([
      props.filters.personId,
      props.filters.query,
      props.filters.time,
      props.filters.kind,
    ]),
  );
  const [readingScope, setReadingScope] = createSignal<string>();
  let main!: HTMLDivElement;
  // The compact layout scrolls the page; the desktop layout scrolls the feed.
  let page: Element | null;
  const away = () => main.scrollTop > 1 || (page?.scrollTop ?? 0) > 1;
  const settle = createTimeout(() => {
    if (!away()) {
      setReadingScope(undefined);
    }
  }, 180);
  onSettled(() => {
    page = main.closest("main.content");
    const scroll = () => {
      if (away()) {
        settle.cancel();
        setReadingScope(scope());
      } else {
        // Momentum and direction reversals can briefly touch the top.
        settle.schedule();
      }
    };
    scroll();
    const stopFeed = listen(main, "scroll", scroll, { passive: true });
    const stopPage = page && listen(page, "scroll", scroll, { passive: true });
    return () => {
      stopFeed();
      stopPage?.();
    };
  });
  type ReadingList = { scope: string; days: HistoryDay[] };
  const list = createMemo<ReadingList>((previous) => {
    const query = scope();
    const current = timeline();
    if (
      readingScope() !== query ||
      previous?.scope !== query ||
      !previous.days.length ||
      !props.result
    ) {
      return { scope: query, days: current.days };
    }
    // Hold placement, not row data or membership. A removed or filtered-out row
    // must never persist just because the reader is away from the top.
    const items = new Map(current.items.map((item) => [item.key, item]));
    const held = new Set(previous.days.flatMap((day) => day.items.map((item) => item.key)));
    const days = previous.days
      .map((day) => ({
        ...day,
        items: day.items.flatMap((item) => items.get(item.key) ?? []),
      }))
      .filter((day) => day.items.length > 0);
    const last = days.at(-1);
    if (!last) {
      return { scope: query, days: current.days };
    }
    // Rows that sort below the last one shown, such as an older page of runs the reader asked
    // for, join the bottom without moving anything above them.
    const lastKey = last.items.at(-1)!.key;
    const after = current.items.findIndex((item) => item.key === lastKey) + 1;
    const tail = groupHistoryDays(current.items.slice(after).filter((item) => !held.has(item.key)));
    if (tail[0]?.key === last.key) {
      days[days.length - 1] = { ...last, items: [...last.items, ...tail.shift()!.items] };
    }
    return { scope: query, days: [...days, ...tail] };
  });
  const shownSessions = createMemo(() =>
    list().days.reduce(
      (count, day) => count + day.items.filter((item) => item.type === "session").length,
      0,
    ),
  );
  const moreRuns = () =>
    props.filters.kind !== "conversations" &&
    !props.filters.personId &&
    props.runs?.entries !== undefined &&
    !props.runs.complete;
  const onlineById = createMemo(
    () =>
      new Map(
        props.presenceViewers.flatMap((person) =>
          person.identity ? [[person.identity.id, person] as const] : [],
        ),
      ),
  );
  const identity = createMemo(() =>
    props.filters.personId
      ? (onlineById().get(props.filters.personId) ??
        projection().people.find((person) => person.id === props.filters.personId) ??
        null)
      : null,
  );
  const people = createMemo(() =>
    projection().people.map((person) => {
      const online = onlineById().get(person.id);
      return online ? Object.assign({}, person, online, { count: person.count }) : person;
    }),
  );
  const selectedPerson = createMemo(() =>
    props.filters.personId
      ? (people().find((person) => person.id === props.filters.personId) ?? identity())
      : null,
  );
  function changeFilters(changes: Partial<SessionActivityFilters>) {
    props.onFiltersChange({ ...props.filters, query: props.searchInputValue, ...changes });
  }
  function selectTime(time: SessionActivityFilters["time"]) {
    changeFilters({ time });
  }
  function feedback(error: string | undefined, pending: boolean) {
    return (
      <>
        <span role={error ? "alert" : "status"} title={error}>
          {error ?? (props.retrying && pending ? t("common.refreshing") : undefined)}
        </span>
        <Show when={Boolean(error || props.retrying)}>
          <button class="btn btn--sm" disabled={pending} onClick={() => props.onRetry()}>
            {t("common.retry")}
          </button>
        </Show>
      </>
    );
  }
  return (
    <div class="activity-feed">
      <div class="activity-feed__toolbar">
        <SettingsSegmented
          mode="buttons"
          class="activity-feed__kind-filter"
          value={props.filters.kind}
          ariaLabel={t("activity.history.kind.label")}
          options={HISTORY_KINDS.map((kind) => ({ value: kind, label: t(KIND_LABELS[kind]) }))}
          onChange={(kind) => changeFilters({ kind })}
          onReselect={(kind) => changeFilters({ kind })}
        />
        <label class="data-table-search activity-feed__search">
          <Icon name="search" />
          <input
            type="search"
            aria-label={t("activityFeed.searchPlaceholder")}
            value={props.searchInputValue}
            placeholder={t("activityFeed.searchPlaceholder")}
            onInput={(event) => changeFilters({ query: event.currentTarget.value })}
          />
        </label>
        <SettingsSegmented
          mode="buttons"
          class="activity-feed__time-filter"
          value={props.filters.time}
          ariaLabel={t("activityFeed.time")}
          options={ACTIVITY_TIME_FILTERS.map((time) => ({
            value: time,
            label: t(TIME_LABELS[time]),
            ariaLabel: t(TIME_LABELS[time]),
            compactLabel: time === "all" ? t(TIME_LABELS[time]) : time,
          }))}
          onChange={selectTime}
          onReselect={selectTime}
        />
        <PeopleControl
          view={props}
          onPersonChange={(personId) => changeFilters({ personId })}
          people={people()}
          selectedPerson={selectedPerson()}
          totalSessions={projection().timeCount}
        />
      </div>
      <div class="activity-feed__feedback">
        <Loading on={request()} fallback={feedback(undefined, true)}>
          <Errored
            fallback={(error) => {
              const failure = error();
              return feedback(formatUiError(failure), false);
            }}
          >
            {(latest(read), feedback(props.error, props.loading || isPending(read)))}
          </Errored>
        </Loading>
      </div>
      <div class="activity-feed__main" ref={(element) => (main = element)}>
        <Errored fallback={() => null}>
          <Loading
            on={request()}
            fallback={!props.result || holding() ? renderActivityLoading() : undefined}
          >
            {
              (latest(read),
              ((props.loading || isPending(read)) && !props.result) || holding()
                ? renderActivityLoading()
                : undefined)
            }
          </Loading>
        </Errored>
        {props.result?.activityPulse && !holding() ? (
          <SessionActivityPulse
            pulse={props.result.activityPulse}
            time={props.filters.time}
            kind={props.filters.personId ? "conversations" : props.filters.kind}
            runs={pulseRuns()}
            options={{ peopleIncomplete: props.result.peopleIncomplete }}
          />
        ) : undefined}
        {props.result && props.filters.personId ? (
          identity() ? (
            <For each={identity() ? [identity()!] : []} keyed={(person) => person.id}>
              {(person) => (
                <IdentityHeader
                  identity={person()}
                  rows={projection().sessions}
                  presentationRevision={props.presentationRevision}
                />
              )}
            </For>
          ) : (
            <section class="activity-feed__not-found" role="status">
              <h2>{t("activityFeed.notFoundTitle")}</h2>
              <p>{t("activityFeed.notFoundDescription")}</p>
            </section>
          )
        ) : undefined}
        {props.result && !holding() && (!props.filters.personId || identity()) ? (
          <>
            {list().days.length > 0 ? (
              <For each={list().days} keyed={(day) => day.key}>
                {(day) => (
                  <section class="activity-feed__day">
                    <h3 class="settings-section__heading">{dayLabel(day().timestamp)}</h3>
                    <DaySessions view={props} scope={scope()} day={day()} />
                  </section>
                )}
              </For>
            ) : (
              <section class="activity-feed__empty" role="status">
                {t(
                  props.filters.kind === "conversations"
                    ? "activityFeed.noSessions"
                    : props.filters.kind === "runs" && props.filters.personId
                      ? "activity.history.runsWithoutPeople"
                      : props.filters.kind === "runs"
                        ? "activity.history.noRuns"
                        : "activity.history.empty",
                )}
              </section>
            )}
            {props.filters.kind !== "runs" && projection().matchedCount > shownSessions() ? (
              <p class="activity-feed__footer">
                {t("activityFeed.showing", {
                  shown: String(shownSessions()),
                  total: String(projection().matchedCount),
                })}
              </p>
            ) : undefined}
            {props.runs?.error && props.filters.kind !== "conversations" ? (
              <p class="activity-feed__footer activity-history__runs-error" role="alert">
                <span>{t("activity.history.runsError", { error: props.runs.error })}</span>
                <button class="btn btn--sm" onClick={() => props.onRunsRetry?.()}>
                  {t("common.retry")}
                </button>
              </p>
            ) : undefined}
            {moreRuns() ? (
              <p class="activity-feed__footer activity-history__more">
                <button
                  class="btn btn--sm"
                  data-history-more-runs=""
                  disabled={props.runs?.loadingMore === true}
                  onClick={() => props.onLoadMoreRuns?.()}
                >
                  {t(
                    props.runs?.loadingMore
                      ? "activity.history.loadingRuns"
                      : "activity.history.olderRuns",
                  )}
                </button>
              </p>
            ) : undefined}
          </>
        ) : undefined}
      </div>
    </div>
  );
}
