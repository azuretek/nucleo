import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { CronCompactJob } from "../../api/types.ts";
import { canUseQuestionPrompts } from "../../app/question-prompt-client.ts";
import {
  createQuestionPromptState,
  disposeQuestionPromptState,
  handleQuestionPromptEvent,
  listQuestionPrompts,
  refreshPendingQuestionsWithRetry,
  setQuestionPromptClient,
} from "../../app/question-prompt.ts";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { isCronInventoryInvalidation } from "../../lib/cron/inventory-connection.ts";
import { readCompactCronInventory } from "../../lib/cron/inventory.ts";
import { formatTimeAgo } from "../../lib/format.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { sessionNavigationTarget } from "../../lib/sessions/route-navigation.ts";
import { composeNeedsYou, type NeedsYouItem } from "./needs-you.ts";

registerEnglishCatalog(registerActivityEnglish);

/** Composes Needs you from the shell's approvals, roster and Inbox, plus questions and automations. */
function createNeedsYouItems() {
  const context = useApplication();
  const [revision, setRevision] = createSignal(0);
  const changed = () => setRevision((value) => value + 1);
  const [automations, setAutomations] = createSignal<readonly CronCompactJob[]>([]);
  const questions = createQuestionPromptState(changed);
  onSettled(() => {
    let cronRead = 0;
    let cronScope: unknown;
    const readAutomations = (force = false) => {
      const snapshot = context.gateway.snapshot;
      const client = snapshot.phase === "connected" ? snapshot.client : null;
      const agentId = context.agentSelection.state.scopeId ?? undefined;
      const scope = JSON.stringify([context.gateway.connectionRevision, agentId]);
      if (!force && scope === cronScope) {
        return;
      }
      cronScope = scope;
      const read = ++cronRead;
      if (!client || !canCallGatewayMethod(snapshot, "cron.list", "operator.read")) {
        setAutomations([]);
        return;
      }
      // The shell reads the same scoped inventory; this read joins it after the first screen.
      void context.connectionBootstrap.run(
        {},
        () =>
          readCompactCronInventory(client, { agentId })
            .then((inventory) => {
              if (read === cronRead) {
                setAutomations(inventory.jobs);
              }
            })
            .catch(() => undefined),
        { background: true },
      );
    };
    const syncQuestions = () => {
      const snapshot = context.gateway.snapshot;
      const client =
        snapshot.phase === "connected" && canUseQuestionPrompts(snapshot) ? snapshot.client : null;
      if (questions.client === client) {
        return;
      }
      setQuestionPromptClient(questions, client);
      if (client) {
        void context.connectionBootstrap.run(
          {},
          async () => refreshPendingQuestionsWithRetry(questions, client),
          { background: true },
        );
      }
    };
    const syncGateway = () => {
      syncQuestions();
      readAutomations();
      changed();
    };
    const stops = [
      context.gateway.subscribe(syncGateway),
      context.gateway.subscribeEvents((event) => {
        if (event.event.startsWith("question.")) {
          handleQuestionPromptEvent(questions, event);
        } else if (event.event === "cron" || isCronInventoryInvalidation(event)) {
          readAutomations(true);
        }
      }),
      context.agentSelection.subscribe(() => readAutomations()),
      context.overlays.subscribe(changed),
      context.sessions.subscribe(changed),
      context.sidebarAttention.subscribe(changed),
    ];
    syncGateway();
    return () => {
      for (const stop of stops) {
        stop();
      }
      cronRead += 1;
      disposeQuestionPromptState(questions);
    };
  });
  return createMemo(() => {
    revision();
    return composeNeedsYou({
      basePath: context.basePath,
      approvals: context.overlays.snapshot.approvalQueue,
      questions: listQuestionPrompts(questions),
      automations: automations(),
      isAutomationResultRead: (jobId, atMs) =>
        context.sidebarAttention.isAutomationResultRead(jobId, atMs),
      outbox: context.sidebarAttention.entries.flatMap((entry) =>
        entry.type === "outbox" ? [entry] : [],
      ),
      sessions: context.sessions.state.result?.sessions ?? [],
      session: (sessionKey, agentId) =>
        sessionNavigationTarget({ context, face: "chat", sessionKey, agentId, exactKey: true }),
    });
  });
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
    </li>
  );
}

/** Everything waiting on a person; absent when nothing waits. */
export function NeedsYou(props: {
  ref: (element: HTMLElement) => void;
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
}) {
  const items = createNeedsYouItems();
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
