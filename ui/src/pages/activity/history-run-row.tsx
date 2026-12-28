import { createMemo, Show } from "solid-js";
import type { CronCompactJob, CronRunLogEntry } from "../../api/types.ts";
import { pathForRoute } from "../../app-route-paths.ts";
import { RunConversationAction } from "../../components/run-conversation-action.tsx";
import { Icon, type IconName } from "../../components/solid/icon.tsx";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { formatRelativeTimestamp } from "../../lib/format.ts";
import { shouldHandleNavigationClick } from "../../lib/navigation-click.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { getLocale, registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { createMediaQuery } from "../../lib/reactive/platform.ts";
import { readVisibleTime } from "../../lib/reactive/visible-clock.ts";
import {
  runConditionFailed,
  runItemKey,
  runOutcome,
  runSource,
  runStartedAt,
  runSummary,
  runTitle,
  type HistoryOutcome,
  type HistorySource,
} from "./history.ts";
import { ACTIVITY_PHONE_QUERY } from "./session-activity.ts";

registerEnglishCatalog(registerActivityEnglish);

const SOURCE_ICONS: Record<HistorySource, IconName> = {
  conversation: "messageSquare",
  scheduled: "calendarClock",
  watch: "target",
  background: "clock",
};

export function HistorySourceChip(props: { source: HistorySource }) {
  return (
    <span
      class={["activity-history__source", `activity-history__source--${props.source}`]}
      data-history-source={props.source}
    >
      {t(`activity.history.source.${props.source}`)}
    </span>
  );
}

export function HistoryOutcomeLabel(props: { outcome: HistoryOutcome }) {
  return (
    <span
      class={["activity-history__outcome", `activity-history__outcome--${props.outcome}`]}
      data-history-outcome={props.outcome}
    >
      {t(`activity.history.outcome.${props.outcome}`)}
    </span>
  );
}

export function HistoryRunRow(props: {
  entry: CronRunLogEntry;
  job?: CronCompactJob;
  /** The automation list was read and no longer holds this run's automation. */
  jobMissing?: boolean;
  elementRef?: (key: string) => (element: HTMLDivElement) => void;
  presentationRevision?: number;
}) {
  const context = useApplication();
  const phone = createMediaQuery(ACTIVITY_PHONE_QUERY);
  const key = () => runItemKey(props.entry);
  const source = createMemo(() => runSource(props.job));
  const outcome = createMemo(() => runOutcome(props.entry));
  const summary = createMemo(() =>
    runConditionFailed(props.entry)
      ? t("activity.history.conditionFailed")
      : runSummary(props.entry),
  );
  const target = createMemo(() => {
    const runId = props.entry.runId;
    const search = props.jobMissing
      ? "?activity"
      : `?${new URLSearchParams({ job: props.entry.jobId, ...(runId ? { run: runId } : {}) })}`;
    return { search, href: `${pathForRoute("cron", context.basePath)}${search}` };
  });
  const relativeTime = () => {
    void props.presentationRevision;
    getLocale();
    readVisibleTime(60_000);
    return formatRelativeTimestamp(runStartedAt(props.entry), { fallback: "" });
  };
  return (
    <div
      ref={[props.elementRef?.(key())]}
      class="activity-feed__session-row activity-feed__session-row--link activity-feed__run-row"
    >
      <a
        class="activity-feed__session"
        data-history-run={key()}
        href={target().href}
        onClick={(event: MouseEvent) => {
          if (shouldHandleNavigationClick(event)) {
            event.preventDefault();
            context.navigate("cron", { search: target().search });
          }
        }}
      >
        <span class="activity-feed__session-avatar activity-feed__run-icon" aria-hidden="true">
          <Icon name={SOURCE_ICONS[source()]} />
        </span>
        <span class="activity-feed__session-main">
          <span class="activity-feed__session-title">{runTitle(props.entry, props.job)}</span>
          {phone() ? (
            <span class="activity-feed__session-meta activity-feed__session-meta--line">
              <HistorySourceChip source={source()} />
              <HistoryOutcomeLabel outcome={outcome()} />
              <span class="activity-feed__session-time">{relativeTime()}</span>
            </span>
          ) : (
            <span class="activity-feed__session-meta">
              <HistorySourceChip source={source()} />
            </span>
          )}
        </span>
        {phone() ? undefined : (
          <span class="activity-feed__session-end">
            <HistoryOutcomeLabel outcome={outcome()} />
            <span class="activity-feed__session-time">
              <span>{relativeTime()}</span>
            </span>
          </span>
        )}
      </a>
      <Show when={summary()}>
        {(text) => (
          <div class="activity-feed__recap" data-history-run-summary={key()}>
            <p class="activity-feed__recap-text">{text()}</p>
          </div>
        )}
      </Show>
      <RunConversationAction entry={props.entry} class="activity-feed__run-actions" />
    </div>
  );
}
