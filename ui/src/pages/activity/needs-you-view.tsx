import { createSignal, For, Show } from "solid-js";
import type { CronCompactJob } from "../../api/types.ts";
import { pathForRoute } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import {
  actOnAutomation,
  type AutomationRowAction,
} from "../../components/automation-row-actions.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { registerCronEnglish } from "../../i18n/locales/en-cron.ts";
import { formatTimeAgo } from "../../lib/format.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { showToast } from "../../lib/toast.ts";
import { automationAttentionStatus } from "./automation-attention-copy.ts";
import { fixAutomationWithAgent } from "./automation-fix.ts";
import { needsYouSource } from "./needs-you-source.ts";
import { groupNeedsYou, type NeedsYouItem } from "./needs-you.ts";

registerEnglishCatalog(registerActivityEnglish);
registerEnglishCatalog(registerCronEnglish);

const NOW_SEARCH = "?view=now";

function NeedsYouRow(props: {
  item: NeedsYouItem;
  canWrite: boolean;
  busy: boolean;
  onAction: (job: CronCompactJob, action: AutomationRowAction) => void;
}) {
  const context = useApplication();
  const when = () =>
    props.item.atMs === undefined
      ? undefined
      : formatTimeAgo(Math.max(0, Date.now() - props.item.atMs));
  return (
    <li class="activity-needs-you__row" data-needs-you-kind={props.item.kind}>
      <span class={["activity-needs-you__kind", `activity-needs-you__kind--${props.item.kind}`]}>
        {t(`activity.needsYou.kind.${props.item.kind}`)}
      </span>
      <span class="activity-needs-you__what">
        <span class="activity-needs-you__title">
          {props.item.title ?? t(`activity.needsYou.fallback.${props.item.kind}`)}
        </span>
        <Show when={props.item.automation}>
          {(automation) => (
            <span class="activity-needs-you__status">
              {automationAttentionStatus(automation().job, automation().attention)}
            </span>
          )}
        </Show>
        <Show when={props.item.detail}>
          {(detail) => <span class="activity-needs-you__detail">{detail()}</span>}
        </Show>
      </span>
      <Show when={when()}>{(text) => <span class="activity-needs-you__when">{text()}</span>}</Show>
      <a
        class="btn btn--sm activity-needs-you__open"
        href={props.item.href}
        onClick={(event) => {
          const route = props.item.route;
          if (route) {
            handleNavigationClick(event, () => context.navigate(route.id, route.options));
          }
        }}
      >
        {t(`activity.needsYou.open.${props.item.kind}`)}
      </a>
      <Show when={props.item.automation}>
        {(automation) => (
          <span
            class="activity-needs-you__actions"
            role="group"
            aria-label={t("cron.actions.moreJob", {
              name: automation().job.displayName ?? automation().job.name,
            })}
          >
            <button
              type="button"
              class="btn btn--sm primary"
              onClick={() => void fixAutomationWithAgent(context, automation().job)}
            >
              <Icon name="wandSparkles" />
              {t("cron.actions.fixWithAgent")}
            </button>
            <Show when={props.canWrite}>
              <button
                type="button"
                class="btn btn--sm"
                disabled={props.busy}
                onClick={() => props.onAction(automation().job, "run")}
              >
                {t("cron.actions.runAgain")}
              </button>
              <Show when={!automation().job.enabled}>
                <button
                  type="button"
                  class="btn btn--sm"
                  disabled={props.busy}
                  onClick={() => props.onAction(automation().job, "toggle")}
                >
                  {t("cron.actions.turnBackOn")}
                </button>
              </Show>
              <button
                type="button"
                class="btn btn--sm"
                onClick={() => props.onAction(automation().job, "edit")}
              >
                {t("cron.detail.edit")}
              </button>
              <button
                type="button"
                class="btn btn--sm danger"
                disabled={props.busy}
                onClick={() => props.onAction(automation().job, "remove")}
              >
                {t("cron.actions.remove")}
              </button>
            </Show>
          </span>
        )}
      </Show>
    </li>
  );
}

export function NeedsYou(props: { basePath: string; navigate: ApplicationContext["navigate"] }) {
  const app = useApplication();
  const gateway = projectGateway(app.gateway);
  const source = projectOwner(needsYouSource(app), (owner) => ({
    items: owner.items,
    automations: owner.automations,
    settled: owner.settled,
  }));
  const [busy, setBusy] = createSignal<ReadonlySet<string>>(new Set());
  const canWrite = () =>
    canCallGatewayMethod(gateway.read().snapshot, "cron.update", "operator.write");
  const openCron = (search: string) => props.navigate("cron", { search });
  const markBusy = (id: string, on: boolean) =>
    setBusy((current) => {
      const next = new Set(current);
      if (on) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  async function act(job: CronCompactJob, action: AutomationRowAction) {
    if (action === "edit") {
      openCron(`?job=${encodeURIComponent(job.id)}&tab=settings`);
      return;
    }
    if (busy().has(job.id)) {
      return;
    }
    const scope = gatewayPresentationScope(app.gateway);
    markBusy(job.id, true);
    try {
      const acted = await actOnAutomation(app, job.id, action, {
        currentJob: () => source.read().automations.find((item) => item.id === job.id),
        navigate: openCron,
        onRemoved: () => undefined,
      });
      if (!acted && scope === gatewayPresentationScope(app.gateway)) {
        showToast({ severity: "error", message: t("activity.attention.unavailable") });
      }
    } finally {
      markBusy(job.id, false);
    }
  }
  const nowHref = () => `${pathForRoute("activity", props.basePath)}${NOW_SEARCH}`;
  return (
    <section class="activity-needs-you" aria-label={t("activity.needsYou.title")}>
      <Show
        when={source.read().items.length > 0}
        fallback={
          <Show when={source.read().settled}>
            <p class="activity-needs-you__empty" role="status">
              {t("activity.needsYou.empty")}{" "}
              <a
                href={nowHref()}
                onClick={(event) =>
                  handleNavigationClick(event, () =>
                    props.navigate("activity", { search: NOW_SEARCH }),
                  )
                }
              >
                {t("activity.needsYou.emptyLink")}
              </a>
            </p>
          </Show>
        }
      >
        <div class="activity-needs-you__list">
          <For each={groupNeedsYou(source.read().items)} keyed={(entry) => entry.group}>
            {(entry) => (
              <section class="activity-needs-you__group" data-needs-you-group={entry().group}>
                <h3 class="activity-needs-you__group-title">
                  {t(`activity.needsYou.groups.${entry().group}`)}
                </h3>
                <ul class="activity-needs-you__rows">
                  <For each={entry().items} keyed={(item) => item.id}>
                    {(item) => (
                      <NeedsYouRow
                        item={item()}
                        canWrite={canWrite()}
                        busy={busy().has(item().automation?.job.id ?? "")}
                        onAction={(job, action) => void act(job, action)}
                      />
                    )}
                  </For>
                </ul>
              </section>
            )}
          </For>
        </div>
      </Show>
    </section>
  );
}
