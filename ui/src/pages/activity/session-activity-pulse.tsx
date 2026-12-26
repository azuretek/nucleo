import { createMemo } from "@solidjs/signals";
import { For, Show } from "solid-js";
import type { SessionActivityPulse } from "../../../../src/shared/session-types.ts";
import { pathForRoute } from "../../app-route-paths.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { formatNumber } from "../../lib/reactive/format.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { activityPulseBucketStart } from "./activity-pulse-window.ts";
import type { HistoryKind } from "./history.ts";
import { TIME_LABELS, type ActivityTimeFilter } from "./session-activity.ts";

registerEnglishCatalog(registerActivityEnglish);

type PulseStat = "sessions" | "runs" | "started" | "people" | "running";

const PULSE_COPY: Record<HistoryKind, { title: string; bucket: string; description: string }> = {
  conversations: {
    title: "activity.pulse.title",
    bucket: "activity.pulse.bucket",
    description: "activity.pulse.description",
  },
  all: {
    title: "activity.pulse.titleAll",
    bucket: "activity.pulse.bucketAll",
    description: "activity.pulse.descriptionAll",
  },
  runs: {
    title: "activity.pulse.titleRuns",
    bucket: "activity.pulse.bucketRuns",
    description: "activity.pulse.descriptionRuns",
  },
};

export function renderSessionActivityPulse(props: {
  pulse: SessionActivityPulse;
  time: ActivityTimeFilter;
  kind?: HistoryKind;
  runs?: { buckets: number[]; count: number; complete: boolean };
  options: { peopleIncomplete?: boolean };
}) {
  const app = useOptionalApplication();
  const kind = (): HistoryKind => (props.runs ? (props.kind ?? "conversations") : "conversations");
  const buckets = createMemo(() => {
    const runs = props.runs?.buckets;
    return kind() === "runs" && runs
      ? runs
      : kind() === "all" && runs
        ? props.pulse.buckets.map((count, index) => count + (runs[index] ?? 0))
        : props.pulse.buckets;
  });
  const stats = (): PulseStat[] =>
    kind() === "runs"
      ? ["runs"]
      : kind() === "all"
        ? ["sessions", "runs", "started", "people", "running"]
        : ["sessions", "started", "people", "running"];
  const statValue = (key: PulseStat) =>
    key === "runs"
      ? props.runs
        ? `${props.runs.count}${props.runs.complete ? "" : "+"}`
        : undefined
      : key === "people" && props.options.peopleIncomplete && props.pulse.people !== undefined
        ? `${props.pulse.people}+`
        : props.pulse[key];
  const statLabel = (key: PulseStat) => {
    const one =
      key === "runs"
        ? props.runs?.count === 1 && props.runs.complete
        : props.pulse[key] === 1 &&
          (key === "sessions" || (key === "people" && !props.options.peopleIncomplete));
    return t(one ? `activity.pulse.${key}One` : `activity.pulse.${key}`);
  };
  const chart = createMemo(() => {
    const formats: Record<ActivityTimeFilter, Intl.DateTimeFormatOptions> = {
      "24h": { hour: "numeric" },
      "7d": { month: "short", day: "numeric" },
      "30d": { month: "short", day: "numeric" },
      all: { month: "short" },
    };
    const time = props.time;
    const pulse = props.pulse;
    const counts = buckets();
    const period = new Intl.DateTimeFormat(undefined, formats[time]);
    // Few wide buckets (7 days, months) leave room for only three labels.
    const labels = counts.length > 12 ? 4 : 2;
    const peak = Math.max(...counts);
    return {
      // The Gateway returns the first requested boundary, which can fall on a local half hour.
      label: (index: number) =>
        period.format(
          time === "24h"
            ? pulse.since + index * 3_600_000
            : activityPulseBucketStart(time, pulse.since, index),
        ),
      windowLabel: time === "all" ? t("activity.pulse.lastYear") : t(TIME_LABELS[time]),
      sessions: counts.reduce((sum, count) => sum + count, 0),
      peak,
      peakIndex: counts.indexOf(peak),
      axis: new Set(
        Array.from({ length: labels + 1 }, (_, index) =>
          Math.round((index * (counts.length - 1)) / labels),
        ),
      ),
    };
  });
  return (
    <section class="activity-pulse">
      <div class="activity-pulse__header">
        <div class="activity-pulse__heading">
          <Icon name="activity" />
          <strong>{t(PULSE_COPY[kind()].title)}</strong>
          <span>{chart().windowLabel}</span>
        </div>
        <div class="activity-pulse__stats">
          <For each={stats()}>
            {(key, index) => (
              <Show when={statValue(key) !== undefined}>
                {index() ? " · " : undefined}
                {key === "running" && props.pulse.running > 0 && app ? (
                  <a
                    class="activity-pulse__now"
                    data-pulse-stat={key}
                    href={`${pathForRoute("activity", app.basePath)}?view=now`}
                    onClick={(event: MouseEvent) =>
                      handleNavigationClick(event, () =>
                        app.navigate("activity", { search: "?view=now" }),
                      )
                    }
                  >
                    <i class="activity-pulse__running" aria-hidden="true" />
                    <b>{statValue(key)}</b> {statLabel(key)}
                  </a>
                ) : (
                  <span
                    data-pulse-stat={key}
                    title={
                      key === "people" && props.options.peopleIncomplete
                        ? t("activityFeed.partialHistoryTooltip")
                        : undefined
                    }
                  >
                    {key === "running" && props.pulse.running > 0 ? (
                      <i class="activity-pulse__running" aria-hidden="true" />
                    ) : undefined}
                    <b>{statValue(key)}</b> {statLabel(key)}
                  </span>
                )}
              </Show>
            )}
          </For>
        </div>
      </div>
      <div
        class="activity-pulse__bars"
        role="img"
        aria-label={t(
          chart().sessions === 0
            ? "activity.pulse.descriptionEmpty"
            : chart().sessions === 1 && kind() === "conversations"
              ? "activity.pulse.descriptionOne"
              : PULSE_COPY[kind()].description,
          {
            window: chart().windowLabel,
            count: String(chart().sessions),
            period: chart().label(chart().peakIndex),
          },
        )}
      >
        <For each={buckets()} keyed={false}>
          {(count, index) => (
            <span
              class="activity-pulse__bar"
              data-bucket={index === buckets().length - 1 ? "current" : "past"}
              style={{
                height: count() > 0 ? "max(3px, " + (count() / chart().peak) * 100 + "%)" : "0",
              }}
              title={t(
                count() === 1 && kind() === "conversations"
                  ? "activity.pulse.bucketOne"
                  : PULSE_COPY[kind()].bucket,
                {
                  period: chart().label(index),
                  count: String(count()),
                },
              )}
            >
              <Show when={count() > 0 && index === chart().peakIndex}>
                <span class="activity-pulse__count">
                  {formatNumber(count(), { notation: "compact", maximumFractionDigits: 1 })}
                </span>
              </Show>
            </span>
          )}
        </For>
        <Show when={chart().sessions === 0}>
          <span class="activity-pulse__empty">{t("activity.pulse.empty")}</span>
        </Show>
      </div>
      <div class="activity-pulse__axis" aria-hidden="true">
        <For each={buckets()} keyed={false}>
          {(_, index) => (
            <span>{chart().axis.has(index) ? <span>{chart().label(index)}</span> : undefined}</span>
          )}
        </For>
      </div>
    </section>
  );
}
