import { For, Show } from "solid-js";
import { Icon } from "../../components/solid/icon.tsx";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { registerCronEnglish } from "../../i18n/locales/en-cron.ts";
import { formatTimeAgo } from "../../lib/format.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { automationAttentionStatus } from "./automation-attention-copy.ts";
import { fixAutomationWithAgent } from "./automation-fix.ts";
import { needsYouSource } from "./needs-you-source.ts";
import type { NeedsYouItem } from "./needs-you.ts";

registerEnglishCatalog(registerActivityEnglish);
registerEnglishCatalog(registerCronEnglish);

function useNeedsYouItems() {
  return projectOwner(needsYouSource(useApplication()), (source) => source.items).read;
}

function NeedsYouRow(props: { item: NeedsYouItem }) {
  const context = useApplication();
  const when = () =>
    props.item.atMs === undefined
      ? undefined
      : formatTimeAgo(Math.max(0, Date.now() - props.item.atMs));
  return (
    <li class="activity-needs-you__row" data-needs-you-kind={props.item.kind}>
      <span class={`activity-needs-you__kind activity-needs-you__kind--${props.item.kind}`}>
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
      <Show when={props.item.automation}>
        {(automation) => (
          <button
            type="button"
            class="btn btn--sm activity-needs-you__fix"
            onClick={() => void fixAutomationWithAgent(context, automation().job)}
          >
            <Icon name="wandSparkles" />
            {t("cron.actions.fixWithAgent")}
          </button>
        )}
      </Show>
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
    </li>
  );
}

/** Everything waiting on a person; absent when nothing waits. */
export function NeedsYou(props: {
  ref: (element: HTMLElement) => void;
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
}) {
  const items = useNeedsYouItems();
  const count = () =>
    items().length === 1
      ? t("activity.needsYou.countOne")
      : t("activity.needsYou.count", { count: String(items().length) });
  return (
    <Show when={items().length > 0}>
      <section
        ref={props.ref}
        class={["activity-needs-you", { "activity-needs-you--collapsed": props.collapsed }]}
        aria-label={t("activity.needsYou.title")}
      >
        <button
          type="button"
          class="activity-needs-you__header"
          aria-expanded={props.collapsed ? "false" : "true"}
          aria-controls="activity-needs-you-rows"
          onClick={() => props.onCollapsedChange(!props.collapsed)}
        >
          <span class="activity-needs-you__heading">{t("activity.needsYou.title")}</span>
          <span class="activity-needs-you__count">{count()}</span>
        </button>
        <Show when={!props.collapsed}>
          <ul class="activity-needs-you__rows" id="activity-needs-you-rows">
            <For each={items()} keyed={(item) => item.id}>
              {(item) => <NeedsYouRow item={item()} />}
            </For>
          </ul>
        </Show>
      </section>
    </Show>
  );
}
