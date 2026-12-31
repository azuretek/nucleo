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
import { pathForRoute } from "../../app-route-paths.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { SettingsSegmented } from "../../components/solid/settings-ui.tsx";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { resolveIdentityHue } from "../../lib/identity-avatar.ts";
import "../../components/solid/viewer-facepile.tsx";
import { shouldHandleNavigationClick } from "../../lib/navigation-click.ts";
import { presenceViewerLabel, type PresenceViewer } from "../../lib/presence-users.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, getLocale, t } from "../../lib/reactive/i18n.ts";
import { createKeyedListMotion } from "../../lib/reactive/keyed-list-motion.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { createPendingFocus } from "../../lib/reactive/pending-focus.ts";
import { createScrollPosition } from "../../lib/reactive/scroll-state.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import { isSessionWorking } from "../../lib/session-run-state.ts";
import { SessionsSearch } from "../sessions/sessions-search.tsx";
import { HistoryRunRow } from "./history-run-row.tsx";
import type { HistoryRunsState } from "./history-runs.ts";
import {
  groupHistoryDays,
  HISTORY_KINDS,
  mergeHistory,
  sessionOutcome,
  type HistoryDay,
  type HistoryItem,
  type HistoryKind,
} from "./history.ts";
import {
  PeriodMenu,
  PersonProfileHeader,
  PersonUsageBlock,
  PersonProfileSkeleton,
  useActivityProfileViewer,
} from "./person-profile.tsx";
import { PeopleControl } from "./session-activity-people.tsx";
import { SessionLinkView } from "./session-activity-row.tsx";
import {
  ACTIVITY_TIME_FILTERS,
  activityRowIdentity,
  defaultTimeFilter,
  projectSessionActivity,
  sessionActivityLocation,
  type SessionActivityFilters,
  timeFilterDays,
} from "./session-activity.ts";

registerEnglishCatalog(registerActivityEnglish);

const ACTIVITY_SEARCH_DEBOUNCE_MS = 200;

type SessionActivityViewProps = {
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
  reserveProfile?: boolean;
  retrying: boolean;
  denied?: boolean;
  runningLimit?: { total: number };
  runningExtras?: ReadonlySet<string>;
  runningUnavailable?: boolean;
  runningRetrying?: boolean;
  initialReadPending?: boolean;
  recentPending?: boolean;
  onRunningRetry?: () => void;
  error?: string;
  onRetry: () => void;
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
const RUNNING_DAY = "running";

function HistoryItemView(props: {
  view: SessionActivityViewProps;
  item: HistoryItem;
  elementRef?: (key: string) => (element: HTMLDivElement) => void;
  viewing?: ReadonlySet<string>;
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
          viewing={props.viewing?.has(props.item.row.key)}
        />
      )}
    </>
  );
}

function DaySessions(props: {
  view: SessionActivityViewProps;
  scope: string;
  day: HistoryDay;
  viewing?: ReadonlySet<string>;
  reading?: boolean;
}) {
  const motion = createKeyedListMotion({
    ids: () => props.day.items.map((item) => item.key),
    scope: () => props.scope,
    // Animated rows and section heights suppress the browser's scroll anchoring for the reader.
    active: () => !props.reading,
    ready: () => Boolean(props.view.result),
  });
  return (
    <div class="activity-feed__sessions" ref={motion.shell}>
      <div ref={motion.content}>
        <For each={props.day.items} keyed={(item) => item.key}>
          {(item) => (
            <HistoryItemView
              view={props.view}
              item={item()}
              elementRef={motion.row}
              viewing={props.viewing}
            />
          )}
        </For>
      </div>
    </div>
  );
}

function renderActivityLoading(profile = false, busy = true, scrollOffset = 0) {
  return (
    <section
      class="activity-feed__loading"
      aria-busy={busy ? "true" : undefined}
      style={{ "min-height": scrollOffset > 0 ? `calc(100dvh + ${scrollOffset}px)` : undefined }}
    >
      <Show when={busy}>
        <span class="sr-only" role="status">
          {t("common.loading")}
        </span>
      </Show>
      <Show when={profile}>
        <div class="activity-profile__loading-heading" aria-hidden="true">
          <span class="skeleton skeleton-line" />
        </div>
      </Show>
      <div
        class="activity-feed__sessions"
        aria-hidden="true"
        style={!profile && scrollOffset > 0 ? { position: "sticky", top: "0" } : undefined}
      >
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
  const read = createDeferred(() => request()?.promise);
  const context = useApplication();
  const projection = createMemo(() => projectSessionActivity(props.result));
  // What is running comes first, then History's newest-first timeline of conversations and
  // background runs, grouped by day.
  const timeline = createMemo(() => {
    const current = projection();
    const extras = props.runningExtras;
    const running = current.sessions.filter(isSessionWorking);
    const listed = current.sessions.filter((row) => !extras?.has(activityRowIdentity(row))).length;
    const items = mergeHistory({
      kind: props.filters.kind,
      sessions: current.sessions.filter((row) => !isSessionWorking(row)),
      sessionsComplete: current.matchedCount <= listed,
      runs: props.runs?.entries ?? [],
      runsComplete: props.runs?.complete ?? true,
    });
    const runningItems =
      props.filters.kind === "runs"
        ? []
        : mergeHistory({
            kind: "conversations",
            sessions: running,
            sessionsComplete: true,
            runs: [],
            runsComplete: true,
          });
    const days: HistoryDay[] = [
      { key: RUNNING_DAY, timestamp: null, items: runningItems },
      ...groupHistoryDays(items),
    ].filter((day) => day.items.length > 0);
    return { items, days };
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
  let page: HTMLElement | null;
  const scrollOffset = () => Math.max(main.scrollTop, page?.scrollTop ?? 0);
  let peopleTrigger: HTMLButtonElement | undefined;
  let focusPeople = false;
  const profile = createMemo(() => Boolean(props.filters.personId));
  const listReturn = createMemo<{ search: string; offset: number }>((previous) => {
    if (profile()) {
      // A bare /activity opens Needs you or Now, so a profile opened directly returns to History.
      return { search: previous?.search ?? "?view=history", offset: main ? scrollOffset() : 0 };
    }
    const search = sessionActivityLocation(props.filters).search;
    return previous?.search === search ? previous : { search, offset: 0 };
  });
  createScrollPosition(() => ({
    restore: {
      identity: [profile()],
      target: page && getComputedStyle(page).overflowY === "auto" ? page : main,
      top: profile() ? 0 : listReturn().offset,
    },
  }));
  createPendingFocus(profile, {
    requested: (showProfile, previous) => previous && !showProfile && focusPeople,
    focus: () => {
      focusPeople = false;
      peopleTrigger?.focus({ preventScroll: true });
    },
  });
  const settle = createTimeout(() => {
    if (scrollOffset() <= 1) {
      setReadingScope(undefined);
    }
  }, 180);
  onSettled(() => {
    page = main.closest<HTMLElement>("main.content");
    const scroll = () => {
      if (scrollOffset() > 1) {
        settle.cancel();
        setReadingScope(scope());
      } else {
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
  type ReadingList = { scope: string | undefined; days: HistoryDay[] };
  const list = createMemo<ReadingList>((previous) => {
    const query = props.initialReadPending ? undefined : scope();
    const current = timeline();
    if (
      !query ||
      readingScope() !== query ||
      previous?.scope !== query ||
      !previous.days.length ||
      !props.result
    ) {
      return { scope: query, days: current.days };
    }
    // Hold placement, not row data or membership. A removed or filtered-out row
    // must never persist just because the reader is away from the top; a held row
    // still moves between Running and the timeline as it starts or stops.
    const items = new Map(current.days.flatMap((day) => day.items).map((item) => [item.key, item]));
    const working = (item: HistoryItem) => item.type === "session" && isSessionWorking(item.row);
    const held = new Set(previous.days.flatMap((day) => day.items.map((item) => item.key)));
    const refreshed = previous.days.map((day) => ({
      ...day,
      items: day.items.flatMap((item) => items.get(item.key) ?? []),
    }));
    const running = refreshed.flatMap((day) => day.items.filter(working));
    const placed = refreshed
      .filter((day) => day.key !== RUNNING_DAY)
      .map((day) => Object.assign({}, day, { items: day.items.filter((item) => !working(item)) }));
    const stopped = refreshed
      .find((day) => day.key === RUNNING_DAY)
      ?.items.filter((item) => !working(item));
    for (const day of groupHistoryDays(stopped ?? []).toReversed()) {
      const index = placed.findIndex((shown) => shown.key === day.key);
      if (index >= 0) {
        placed[index] = { ...placed[index]!, items: [...day.items, ...placed[index]!.items] };
      } else {
        placed.unshift(day);
      }
    }
    let timelineDays = placed.filter((day) => day.items.length > 0);
    const last = timelineDays.at(-1);
    if (last) {
      // Rows that sort below the last one shown, such as an older page of runs the reader asked
      // for, join the bottom without moving anything above them.
      const lastKey = last.items.at(-1)!.key;
      const after = current.items.findIndex((item) => item.key === lastKey) + 1;
      const tail = groupHistoryDays(
        current.items.slice(after).filter((item) => !held.has(item.key)),
      );
      if (tail[0]?.key === last.key) {
        timelineDays[timelineDays.length - 1] = {
          ...last,
          items: [...last.items, ...tail.shift()!.items],
        };
      }
      timelineDays = [...timelineDays, ...tail];
    } else {
      timelineDays = groupHistoryDays(current.items);
    }
    return {
      scope: query,
      days: [{ key: RUNNING_DAY, timestamp: null, items: running }, ...timelineDays].filter(
        (day) => day.items.length > 0,
      ),
    };
  });
  // A failed Running read still owns its section, so the list never reads as empty.
  const days = createMemo(() =>
    props.runningUnavailable &&
    props.filters.kind !== "runs" &&
    !list().days.some((day) => day.key === RUNNING_DAY)
      ? [{ key: RUNNING_DAY, timestamp: null, items: [] }, ...list().days]
      : list().days,
  );
  const shownCount = createMemo(() => {
    const extras = props.runningExtras;
    let count = 0;
    for (const { items } of list().days) {
      for (const item of items) {
        if (item.type === "session" && !extras?.has(activityRowIdentity(item.row))) {
          count += 1;
        }
      }
    }
    return count;
  });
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
  const profileReference = () =>
    !props.denied && (props.result || props.loading || props.reserveProfile || props.error)
      ? props.filters.personId
      : null;
  const identity = createMemo<PresenceViewer | null>((previous) => {
    const personId = profileReference();
    if (!personId) {
      return null;
    }
    const known =
      onlineById().get(personId) ??
      projection().people.find((person) => person.id === personId) ??
      (previous?.id === personId ? previous : undefined);
    return (
      known ??
      (props.result?.involvingProfileId === personId
        ? { id: personId, identity: { type: "profile", id: personId }, watchedSessions: [] }
        : null)
    );
  });
  const people = createMemo(() =>
    projection().people.map((person) => {
      const online = onlineById().get(person.id);
      return online ? Object.assign({}, person, online, { count: person.count }) : person;
    }),
  );
  let pendingSearch: { query: string; scope: string } | undefined;
  const searchTimer = createTimeout(() => {
    if (pendingSearch?.scope === scope()) {
      changeFilters({});
    }
    pendingSearch = undefined;
  }, ACTIVITY_SEARCH_DEBOUNCE_MS);
  function changeFilters(changes: Partial<SessionActivityFilters>) {
    const query = pendingSearch?.scope === scope() ? pendingSearch.query : props.searchInputValue;
    pendingSearch = undefined;
    searchTimer.cancel();
    props.onFiltersChange({ ...props.filters, query, ...changes });
  }
  function changeSearch(query: string) {
    if (!query) {
      changeFilters({ query });
      return;
    }
    pendingSearch = { query, scope: scope() };
    searchTimer.schedule();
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
  const viewing = createMemo(() => new Set(identity()?.watchedSessions ?? []));
  const pendingProfile = () => !props.result && !props.error && profileReference();
  const profileViewer = useActivityProfileViewer(
    () => (props.result ? (identity()?.id ?? null) : profileReference()),
    onlineById,
  );
  const shownPerson = () => (identity()?.name ? identity() : (profileViewer() ?? identity()));
  const profileHue = createMemo(() => {
    const id = shownPerson()?.id;
    return id ? resolveIdentityHue({ id }) : undefined;
  });
  const searchInput = (label: () => string) => (
    <SessionsSearch
      class="activity-feed__search"
      label={label()}
      value={props.searchInputValue}
      onInput={changeSearch}
    />
  );
  const feedbackRegion = () => (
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
  );
  const loadingRows = (busy = true) =>
    (!props.result || holding()) && !props.denied && !props.error
      ? renderActivityLoading(
          Boolean(props.filters.personId),
          busy,
          profile() ? scrollOffset() : listReturn().offset,
        )
      : undefined;
  const loadingRegion = () => (
    <Errored fallback={() => null}>
      <Loading on={request()} fallback={loadingRows()}>
        {
          (latest(read),
          props.loading || isPending(read) || holding()
            ? loadingRows()
            : props.reserveProfile
              ? loadingRows(false)
              : undefined)
        }
      </Loading>
    </Errored>
  );
  const restoring = () => props.initialReadPending && !profile() && listReturn().offset > 0;
  const pendingRows = () => props.recentPending || restoring();
  const sessionList = () => (
    <>
      {days().length > 0 ? (
        <For each={days()} keyed={(day) => day.key}>
          {(day) => (
            <section class="activity-feed__day">
              <h3 class="settings-section__heading">
                {day().key === RUNNING_DAY ? t("activityFeed.running") : dayLabel(day().timestamp)}
              </h3>
              <DaySessions
                view={props}
                scope={scope()}
                day={day()}
                viewing={viewing()}
                reading={readingScope() === scope()}
              />
              <Show when={day().key === RUNNING_DAY && props.runningUnavailable}>
                <div class="activity-feed__note" data-activity-running-unavailable>
                  <span role="alert">{t("activityFeed.runningUnavailable")}</span>
                  <button
                    class="activity-feed__note-action"
                    aria-label={t("activityFeed.runningRetry")}
                    disabled={props.runningRetrying || props.retrying}
                    onClick={() => (props.onRunningRetry ?? props.onRetry)()}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              </Show>
              <Show when={day().key === RUNNING_DAY && props.runningLimit}>
                {(limit) => (
                  <p class="activity-feed__footer" role="status">
                    {t("activityFeed.runningLimit", {
                      shown: String(day().items.length),
                      total: String(limit().total),
                    })}
                  </p>
                )}
              </Show>
            </section>
          )}
        </For>
      ) : pendingRows() ? undefined : (
        <section class="activity-feed__empty" role="status">
          {props.filters.kind === "runs"
            ? t(
                props.filters.personId
                  ? "activity.history.runsWithoutPeople"
                  : "activity.history.noRuns",
              )
            : props.filters.query.trim() || props.filters.personId
              ? t(
                  props.filters.personId || props.filters.kind === "conversations"
                    ? "activityFeed.noSessions"
                    : "activity.history.empty",
                )
              : t(
                  props.filters.time === ACTIVITY_TIME_FILTERS.at(-1)
                    ? "activityFeed.noSessionsInLongestPeriod"
                    : "activityFeed.noSessionsInPeriod",
                  { days: String(timeFilterDays(props.filters.time)) },
                )}
        </section>
      )}
      <Show when={pendingRows()}>{renderActivityLoading(false, true, listReturn().offset)}</Show>
      {props.filters.kind !== "runs" && projection().matchedCount > shownCount() ? (
        <p class="activity-feed__footer">
          {t("activityFeed.showing", {
            shown: String(shownCount()),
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
  );
  return (
    <div class={["activity-feed", { "activity-feed--profile": Boolean(props.filters.personId) }]}>
      <Show when={!props.filters.personId}>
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
          {searchInput(() => t("activityFeed.searchPlaceholder"))}
          <div class="activity-feed__feedback">{feedbackRegion()}</div>
          <PeopleControl
            view={props}
            triggerRef={(element) => (peopleTrigger = element)}
            onPersonChange={(personId) =>
              changeFilters({ personId, time: defaultTimeFilter(personId) })
            }
            people={people()}
            totalSessions={projection().timeCount}
          />
          <PeriodMenu time={props.filters.time} onChange={selectTime} />
        </div>
      </Show>
      <div
        class={["activity-feed__main", { "activity-profile": Boolean(props.filters.personId) }]}
        ref={(element) => (main = element)}
        style={{
          "--activity-profile-hue": profileHue() === undefined ? undefined : String(profileHue()),
          "overflow-anchor": restoring() ? "none" : undefined,
        }}
      >
        <Show when={props.filters.personId}>
          <div class="activity-profile__wash" aria-hidden="true" />
          <nav class="activity-profile__crumb" aria-label={t("activity.profile.breadcrumb")}>
            <a
              href={pathForRoute("activity", context.basePath) + listReturn().search}
              data-app-route
              onClick={(event) => {
                focusPeople = event.detail === 0 && shouldHandleNavigationClick(event);
              }}
            >
              <Icon name="chevronLeft" />
              {t("activity.profile.back")}
            </a>
          </nav>
          <Show
            when={shownPerson()}
            fallback={
              <Show when={pendingProfile()}>
                <PersonProfileSkeleton />
              </Show>
            }
          >
            {(person) => (
              <PersonProfileHeader
                person={person()}
                presentationRevision={props.presentationRevision}
              />
            )}
          </Show>
          <Show
            when={identity() || pendingProfile()}
            fallback={
              <>
                <div class="activity-feed__feedback activity-profile__feedback">
                  {feedbackRegion()}
                </div>
                <Show when={props.result}>
                  <section class="activity-feed__not-found" role="status">
                    <h2>{t("activityFeed.notFoundTitle")}</h2>
                    <p>{t("activity.profile.notFound")}</p>
                  </section>
                </Show>
              </>
            }
          >
            <PersonUsageBlock person={identity()} time={props.filters.time} />
            <div class="activity-profile__toolbar">
              {searchInput(() => {
                const person = shownPerson();
                return person
                  ? t("activity.profile.search", { name: presenceViewerLabel(person) })
                  : t("activityFeed.searchPlaceholder");
              })}
              <div class="activity-feed__feedback activity-profile__feedback">
                {feedbackRegion()}
              </div>
              <PeriodMenu time={props.filters.time} onChange={selectTime} />
            </div>
          </Show>
        </Show>
        {loadingRegion()}
        {props.result && !holding() && (!props.filters.personId || identity())
          ? sessionList()
          : undefined}
      </div>
    </div>
  );
}
