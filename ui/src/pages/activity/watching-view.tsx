import { createMemo, createSignal, For, Show } from "solid-js";
import type { CronCompactJob, CronJob } from "../../api/types.ts";
import { pathForRoute } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { hasOperatorReadAccess, readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { createScopedCronInventory } from "../../components/app-sidebar-automations.tsx";
import {
  actOnAutomation,
  type AutomationRowAction,
} from "../../components/automation-row-actions.ts";
import {
  AutomationRowMenu,
  type AutomationMenuPoint,
} from "../../components/automation-row-menu.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { PanelEmptyState } from "../../components/solid/panel-empty-state.tsx";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { registerCronEnglish } from "../../i18n/locales/en-cron.ts";
import { automationAttention } from "../../lib/cron/automation-attention.ts";
import { automationListGroup } from "../../lib/cron/automation-groups.ts";
import { automationTitle } from "../../lib/cron/automation-title.ts";
import { patchCronJobDefinition } from "../../lib/cron/job-definition.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { createMsFormatter, formatTimeAgo } from "../../lib/format.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { formatMissingOperatorReadScopeMessage } from "../../lib/permission-error.ts";
import { formatCronCadence } from "../../lib/presenter.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { showToast } from "../../lib/toast.ts";
import { automationAttentionStatus } from "./automation-attention-copy.ts";
import { fixAutomationWithAgent } from "./automation-fix.ts";
import {
  groupWatching,
  watchingGroups,
  watchingLastResult,
  watchingNextCheck,
  type WatchingGroup,
} from "./watching.ts";

registerEnglishCatalog(registerCronEnglish);
registerEnglishCatalog(registerActivityEnglish);

const HISTORY_RUNS_SEARCH = "?view=history&kind=runs";

const formatTimeToday = createMsFormatter({ hour: "numeric", minute: "2-digit" });
const formatLaterDay = createMsFormatter({
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function nextCheckText(job: CronCompactJob, group: WatchingGroup): string {
  const next = watchingNextCheck(job, group);
  if (next.kind !== "scheduled") {
    return t(`activity.watching.next.${next.kind}`);
  }
  return new Date(next.atMs).toDateString() === new Date().toDateString()
    ? t("cron.scheduleLabel.today", { time: formatTimeToday(next.atMs) })
    : formatLaterDay(next.atMs);
}

function WatchingRow(props: {
  job: CronCompactJob;
  group: WatchingGroup;
  basePath: string;
  canWrite: boolean;
  toggling: boolean;
  menuOpen: boolean;
  onOpen: () => void;
  onToggle: () => void;
  onMenu: (anchor: HTMLElement) => void;
  onFix: () => void;
  onAction: (action: AutomationRowAction) => void;
}) {
  const title = createMemo(() => automationTitle(props.job));
  const attention = createMemo(() =>
    props.group === "attention" ? automationAttention(props.job) : null,
  );
  const last = createMemo(() => watchingLastResult(props.job));
  const cadence = () =>
    props.job.enabled && props.job.schedule
      ? formatCronCadence({ schedule: props.job.schedule })
      : undefined;
  const search = () => `?job=${encodeURIComponent(props.job.id)}`;
  return (
    <li
      class={[
        "activity-watching__row",
        {
          "activity-watching__row--paused": props.group === "paused",
          "activity-watching__row--attention": attention() !== null,
        },
      ]}
      data-automation-id={props.job.id}
    >
      <a
        class="activity-watching__open"
        href={`${pathForRoute("cron", props.basePath)}${search()}`}
        onClick={(event) => handleNavigationClick(event, () => props.onOpen())}
      >
        <span class="activity-watching__title">{title().title}</span>
        <Show when={title().name}>
          {(name) => <span class="activity-watching__name">{name()}</span>}
        </Show>
        <Show when={attention()}>
          {(state) => (
            <span class="activity-watching__status">
              {automationAttentionStatus(props.job, state())}
            </span>
          )}
        </Show>
      </a>
      <span class="activity-watching__next">
        <span>{nextCheckText(props.job, props.group)}</span>
        <Show when={cadence()}>{(text) => <small>{text()}</small>}</Show>
      </span>
      <span class="activity-watching__last">
        <span class="activity-watching__result">
          <Show when={last().outcome} fallback={<span>{t("activity.watching.outcome.none")}</span>}>
            {(outcome) => (
              <span
                class={["activity-watching__outcome", `activity-watching__outcome--${outcome()}`]}
              >
                {t(`activity.watching.outcome.${outcome()}`)}
              </span>
            )}
          </Show>
          <Show when={last().summary}>
            {(summary) => <span class="activity-watching__summary">{summary()}</span>}
          </Show>
        </span>
        <Show when={last().atMs}>
          {(atMs) => <small>{formatTimeAgo(Math.max(0, Date.now() - atMs()))}</small>}
        </Show>
      </span>
      <span class="activity-watching__actions">
        <Show when={props.canWrite}>
          <button
            type="button"
            class="btn btn--sm"
            disabled={props.toggling}
            onClick={() => props.onToggle()}
          >
            {t(props.job.enabled ? "activity.watching.pause" : "cron.actions.turnBackOn")}
          </button>
        </Show>
        <button
          type="button"
          class="btn btn--sm btn--icon activity-watching__more"
          aria-haspopup="menu"
          aria-label={t("cron.actions.moreJob", { name: props.job.displayName ?? props.job.name })}
          aria-expanded={props.menuOpen ? "true" : "false"}
          onClick={(event) => props.onMenu(event.currentTarget)}
        >
          <Icon name="moreHorizontal" />
        </button>
      </span>
      <Show when={attention()}>
        <span
          class="activity-watching__fix"
          role="group"
          aria-label={t("cron.actions.moreJob", { name: props.job.displayName ?? props.job.name })}
        >
          <button type="button" class="btn btn--sm primary" onClick={() => props.onFix()}>
            <Icon name="wandSparkles" />
            {t("cron.actions.fixWithAgent")}
          </button>
          <Show when={props.canWrite}>
            <button
              type="button"
              class="btn btn--sm"
              disabled={props.toggling}
              onClick={() => props.onAction("run")}
            >
              {t("cron.actions.runAgain")}
            </button>
            <Show when={!props.job.enabled}>
              <button
                type="button"
                class="btn btn--sm"
                disabled={props.toggling}
                onClick={() => props.onAction("toggle")}
              >
                {t("cron.actions.turnBackOn")}
              </button>
            </Show>
            <button type="button" class="btn btn--sm" onClick={() => props.onAction("edit")}>
              {t("cron.detail.edit")}
            </button>
            <button
              type="button"
              class="btn btn--sm danger"
              disabled={props.toggling}
              onClick={() => props.onAction("remove")}
            >
              {t("cron.actions.remove")}
            </button>
          </Show>
        </span>
      </Show>
    </li>
  );
}

export function Watching(props: { basePath: string; navigate: ApplicationContext["navigate"] }) {
  const { app, inventory, retry, scoped } = createScopedCronInventory();
  const gateway = projectGateway(app.gateway);
  const attention = projectOwner(app.sidebarAttention, (owner) => owner);
  const groups = createMemo(() => groupWatching(scoped()));
  const [menu, setMenu] = createSignal<AutomationMenuPoint | null>(null);
  const [toggling, setToggling] = createSignal<ReadonlySet<string>>(new Set());
  const canWrite = () =>
    canCallGatewayMethod(gateway.read().snapshot, "cron.update", "operator.write");
  const cronPath = () => pathForRoute("cron", props.basePath);
  const readDenied = () => {
    const snapshot = gateway.read().snapshot;
    return snapshot.phase === "connected" && !hasOperatorReadAccess(snapshot.hello?.auth ?? null);
  };
  const openCron = (search: string) => props.navigate("cron", { search });
  const setBusy = (id: string, busy: boolean) =>
    setToggling((current) => {
      const next = new Set(current);
      if (busy) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  const currentJob = (id: string) => inventory().jobs.find((item) => item.id === id);
  async function act(job: CronCompactJob, action: AutomationRowAction) {
    if (action === "edit") {
      openCron(`?job=${encodeURIComponent(job.id)}&tab=settings`);
      return;
    }
    if (toggling().has(job.id)) {
      return;
    }
    const scope = gatewayPresentationScope(app.gateway);
    setBusy(job.id, true);
    try {
      const acted = await actOnAutomation(app, job.id, action, {
        currentJob: () => currentJob(job.id),
        navigate: openCron,
        onRemoved: () => undefined,
      });
      if (!acted && scope === gatewayPresentationScope(app.gateway)) {
        showToast({ severity: "error", message: t("activity.attention.unavailable") });
      }
    } finally {
      setBusy(job.id, false);
    }
  }
  async function toggle(job: CronCompactJob) {
    const client = app.gateway.snapshot.client;
    if (!client || toggling().has(job.id)) {
      return;
    }
    const scope = gatewayPresentationScope(app.gateway);
    setBusy(job.id, true);
    try {
      const current = await client.request<CronJob>("cron.get", { id: job.id });
      await patchCronJobDefinition(client, current, { enabled: !current.enabled });
    } catch (error) {
      if (scope === gatewayPresentationScope(app.gateway)) {
        showToast({ severity: "error", message: formatUiError(error) });
      }
    } finally {
      setBusy(job.id, false);
    }
  }
  return (
    <section class="activity-watching" aria-label={t("activity.tabs.watching")}>
      <div class="activity-watching__toolbar">
        <Show when={readGatewayOperatorAccess(gateway.read().snapshot).canAdmin}>
          <a
            class="btn btn--sm primary"
            href={`${cronPath()}?new`}
            onClick={(event) => handleNavigationClick(event, () => openCron("?new"))}
          >
            <Icon name="plus" />
            {t("cron.list.newTask")}
          </a>
        </Show>
        <a
          class="btn btn--sm"
          href={`${pathForRoute("activity", props.basePath)}${HISTORY_RUNS_SEARCH}`}
          onClick={(event) =>
            handleNavigationClick(event, () =>
              props.navigate("activity", { search: HISTORY_RUNS_SEARCH }),
            )
          }
        >
          <Icon name="activity" />
          {t("cron.list.runHistory")}
        </a>
      </div>
      <Show when={inventory().error}>
        {(error) => (
          <InlineAlert
            tone="danger"
            action={
              <button type="button" class="btn btn--sm" onClick={retry}>
                {t("common.retry")}
              </button>
            }
          >
            {error()}
          </InlineAlert>
        )}
      </Show>
      <Show
        when={scoped().length > 0}
        fallback={
          <Show
            when={!readDenied()}
            fallback={
              <InlineAlert tone="warning">
                {formatMissingOperatorReadScopeMessage("scheduled tasks")}
              </InlineAlert>
            }
          >
            <Show when={!inventory().error}>
              <PanelEmptyState
                icon={<Icon name="automations" />}
                heading={t("cron.list.emptyTitle")}
                description={t("cron.list.emptyHint")}
              />
            </Show>
          </Show>
        }
      >
        <div class="activity-watching__list">
          <div class="activity-watching__columns" aria-hidden="true">
            <span>{t("activity.watching.columns.purpose")}</span>
            <span>{t("activity.watching.columns.next")}</span>
            <span>{t("activity.watching.columns.last")}</span>
          </div>
          <For each={watchingGroups}>
            {(group) => (
              <Show when={groups()[group].length > 0}>
                <section class="activity-watching__group" data-watching-group={group}>
                  <h3 class="activity-watching__group-title">
                    {t(`activity.watching.groups.${group}`)}
                  </h3>
                  <ul class="activity-watching__rows">
                    <For each={groups()[group]} keyed={(job) => job.id}>
                      {(job) => (
                        <WatchingRow
                          job={job()}
                          group={group}
                          basePath={props.basePath}
                          canWrite={canWrite()}
                          toggling={toggling().has(job().id)}
                          menuOpen={menu()?.id === job().id}
                          onOpen={() => openCron(`?job=${encodeURIComponent(job().id)}`)}
                          onToggle={() => void toggle(job())}
                          onFix={() => void fixAutomationWithAgent(app, job())}
                          onAction={(action) => void act(job(), action)}
                          onMenu={(anchor) => {
                            const rect = anchor.getBoundingClientRect();
                            setMenu((current) =>
                              current?.id === job().id
                                ? null
                                : { id: job().id, anchor, x: rect.left, y: rect.bottom },
                            );
                          }}
                        />
                      )}
                    </For>
                  </ul>
                </section>
              </Show>
            )}
          </For>
        </div>
      </Show>
      <Show when={menu()} keyed>
        {(point) => {
          const job = () => scoped().find((item) => item.id === point.id);
          return (
            <Show when={job()}>
              {(listed) => (
                <AutomationRowMenu
                  point={point}
                  job={listed()}
                  unread={
                    automationListGroup(listed(), (jobId, atMs) =>
                      attention.read().isAutomationResultRead(jobId, atMs),
                    ) === "results"
                  }
                  currentJob={() => currentJob(point.id)}
                  navigate={openCron}
                  turnBackOn
                  onFixWithAgent={
                    automationAttention(listed())
                      ? () => void fixAutomationWithAgent(app, listed())
                      : undefined
                  }
                  onRemoved={() => undefined}
                  onClose={() => setMenu((current) => (current === point ? null : current))}
                />
              )}
            </Show>
          );
        }}
      </Show>
    </section>
  );
}
