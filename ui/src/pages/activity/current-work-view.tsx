import { dynamic } from "@solidjs/web";
import {
  Errored,
  For,
  createDeferred,
  createMemo,
  isPending,
  latest,
  Loading,
  Show,
} from "solid-js";
import type {
  AgentsListResult,
  CronCompactJob,
  GatewaySessionRow,
  SessionsListResult,
} from "../../api/types.ts";
import { pathForRoute } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { progressCardHeadsUp } from "../../components/session-progress-card.ts";
import { SettingsStatus } from "../../components/solid/settings-ui.tsx";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { normalizeAgentLabel } from "../../lib/agents/display.ts";
import { automationTitle } from "../../lib/cron/automation-title.ts";
import { formatTimeAgo } from "../../lib/format.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { projectProgressCard } from "../../lib/reactive/domain-keyed.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { readVisibleTime } from "../../lib/reactive/visible-clock.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import { sessionProgressCardsForGateway } from "../../lib/session-progress-cards.ts";
import {
  isSessionKeyAddressable,
  resolveSessionPreferredFace,
  sessionNavigationTarget,
} from "../../lib/sessions/route-navigation.ts";
import {
  buildJustFinished,
  buildNowEntries,
  runningAutomations,
  type JustFinished,
  type NowChild,
  type NowEntry,
} from "./now.ts";

registerEnglishCatalog(registerActivityEnglish);

type CurrentWorkProps = {
  agents?: AgentsListResult["agents"];
  basePath: string;
  fallbackAgentId: string;
  mainKey: string;
  globalScope: boolean;
  navigate: ApplicationContext["navigate"];
  connected: boolean;
  result?: SessionsListResult;
  /** The session roster, for parents and background commands outside the active list. */
  roster?: readonly GatewaySessionRow[];
  automations?: readonly CronCompactJob[];
  read?: { promise: Promise<void> };
  loading: boolean;
  incomplete: boolean;
  error?: string;
  onRetry: () => void;
};

function sessionTarget(
  owner: CurrentWorkProps,
  sessionKey: string,
  row: GatewaySessionRow | undefined,
  agentId: string | undefined,
) {
  if (!isSessionKeyAddressable(sessionKey, owner.globalScope)) {
    return null;
  }
  const face = row ? resolveSessionPreferredFace(row) : "chat";
  const target = sessionNavigationTarget({
    face,
    sessionKey,
    basePath: owner.basePath,
    fallbackAgentId: row?.agentId ?? agentId ?? owner.fallbackAgentId,
    mainKey: owner.mainKey,
    row,
  });
  return { face, ...target };
}

type SessionTarget = NonNullable<ReturnType<typeof sessionTarget>>;

function automationTarget(owner: CurrentWorkProps, jobId: string) {
  const search = `?job=${encodeURIComponent(jobId)}`;
  return { search, href: `${pathForRoute("cron", owner.basePath)}${search}` };
}

function stateStatus(state: NowEntry["state"]) {
  switch (state) {
    case "queued":
      return { kind: "warn" as const, label: t("activity.currentWork.queued") };
    case "waiting-children":
      return { kind: "running" as const, label: t("activity.currentWork.waitingChildren") };
    case "waiting-background":
      return { kind: "running" as const, label: t("activity.currentWork.waitingBackground") };
    case "running":
      return { kind: "running" as const, label: t("activity.status.running") };
  }
  return state satisfies never;
}

function progressLine(entry: NowEntry): string | undefined {
  const summary = entry.row?.activitySummary;
  const text = summary?.state !== "unavailable" ? summary?.text?.trim() : undefined;
  if (text) {
    return text;
  }
  const helpers = entry.children.filter((child) => child.kind === "subagent").length;
  if (entry.state === "waiting-children" && helpers > 0) {
    return helpers === 1
      ? t("activity.currentWork.helpersWorkingOne")
      : t("activity.currentWork.helpersWorking", { count: String(helpers) });
  }
  return undefined;
}

function NowChildLine(props: {
  owner: CurrentWorkProps;
  child: NowChild;
  parent: SessionTarget | null;
}) {
  const subagent = () => (props.child.kind === "subagent" ? props.child.row : undefined);
  const target = createMemo(() => {
    const row = subagent();
    return row ? sessionTarget(props.owner, row.key, row, row.agentId ?? undefined) : props.parent;
  });
  const ChildRow = dynamic(() => (target() ? "a" : "span"));
  const status = () =>
    subagent()?.status === "queued"
      ? t("activity.currentWork.childQueued")
      : t("activity.currentWork.childRunning");
  return (
    <li>
      <ChildRow
        class="activity-current-work__child"
        data-session-key={subagent()?.key}
        href={target()?.href ?? undefined}
        onClick={
          target()
            ? (event: MouseEvent) =>
                handleNavigationClick(event, () =>
                  props.owner.navigate(target()!.face, target()!.options),
                )
            : undefined
        }
      >
        <span class="activity-current-work__child-name">
          {props.child.kind === "subagent"
            ? resolveSessionDisplayName(props.child.row.key, props.child.row)
            : props.child.count === 1
              ? t("activity.currentWork.backgroundCommand")
              : t("activity.currentWork.backgroundCommands", { count: String(props.child.count) })}
        </span>
        <span class="activity-current-work__child-status">{status()}</span>
      </ChildRow>
    </li>
  );
}

function CurrentSession(props: { owner: CurrentWorkProps; entry: NowEntry; agentLabel?: string }) {
  const row = () => props.entry.row;
  const agentId = () => row()?.agentId ?? props.entry.agentId;
  const target = createMemo(() =>
    sessionTarget(props.owner, props.entry.sessionKey, row(), agentId()),
  );
  const CurrentRow = dynamic(() => (target() ? "a" : "div"));
  const status = () => stateStatus(props.entry.state);
  const context = useOptionalApplication();
  const progressScope = createMemo(
    () => {
      const id = agentId();
      return {
        store: context ? sessionProgressCardsForGateway(context.gateway) : undefined,
        target: { sessionKey: props.entry.sessionKey, ...(id ? { agentId: id } : {}) },
        options: {
          admitAutomaticRead: () =>
            canCallGatewayMethod(context?.gateway.snapshot, "progressCard.get", "operator.read"),
        },
      };
    },
    {
      equals: (a, b) =>
        a.store === b.store &&
        a.target.sessionKey === b.target.sessionKey &&
        a.target.agentId === b.target.agentId,
    },
  );
  const progress = projectProgressCard(() => progressScope());
  const plan = createMemo(() =>
    progressCardHeadsUp(
      progress.read().card,
      row()?.status,
      row()?.startedAt,
      row()?.hasActiveRun === true || props.entry.state === "waiting-background",
      row()?.hasActiveSubagentRun === true ||
        props.entry.children.some((child) => child.kind === "subagent"),
      row()?.endedAt,
    ),
  );
  return (
    <div class="activity-current-work__entry">
      <CurrentRow
        class="activity-current-work__row"
        data-session-key={props.entry.sessionKey}
        data-agent-id={agentId() ?? undefined}
        data-now-state={props.entry.state}
        href={target()?.href ?? undefined}
        onClick={
          target()
            ? (event: MouseEvent) =>
                handleNavigationClick(event, () =>
                  props.owner.navigate(target()!.face, target()!.options),
                )
            : undefined
        }
      >
        <span class="activity-current-work__copy">
          <span class="activity-current-work__title">
            {resolveSessionDisplayName(props.entry.sessionKey, row())}
          </span>
          <span class="activity-current-work__agent" title={agentId() ?? undefined}>
            {agentId()
              ? t("activityFeed.agentLabel", { value: props.agentLabel ?? agentId()! })
              : props.entry.sessionKey}
          </span>
          <Show
            when={plan()}
            fallback={
              <Show when={progressLine(props.entry)}>
                {(line) => <span class="activity-current-work__progress">{line()}</span>}
              </Show>
            }
          >
            {(step) => (
              <>
                <span class="activity-current-work__progress">{step().step}</span>
                <span
                  class="activity-current-work__bar"
                  role="progressbar"
                  aria-label={t("activity.currentWork.planProgress")}
                  aria-valuemin="0"
                  aria-valuemax={String(step().total)}
                  aria-valuenow={String(step().completed)}
                  aria-valuetext={t("sessionProgressCard.countLabel", {
                    completed: String(step().completed),
                    total: String(step().total),
                  })}
                >
                  <span
                    class="activity-current-work__bar-fill"
                    style={{ width: (step().completed / step().total) * 100 + "%" }}
                  />
                </span>
              </>
            )}
          </Show>
        </span>
        <SettingsStatus kind={status().kind} label={status().label} />
      </CurrentRow>
      <Show when={props.entry.children.length > 0}>
        <ul class="activity-current-work__children">
          <For each={props.entry.children}>
            {(child) => <NowChildLine owner={props.owner} child={child} parent={target()} />}
          </For>
        </ul>
      </Show>
    </div>
  );
}

function NowLink(props: {
  href: string;
  onOpen: () => void;
  data: Record<string, string>;
  title: string;
  detail: string;
  status: { kind: "running" | "ok" | "danger"; label: string };
}) {
  return (
    <div class="activity-current-work__entry">
      <a
        class="activity-current-work__row"
        {...props.data}
        href={props.href}
        onClick={(event: MouseEvent) => handleNavigationClick(event, () => props.onOpen())}
      >
        <span class="activity-current-work__copy">
          <span class="activity-current-work__title">{props.title}</span>
          <span class="activity-current-work__agent">{props.detail}</span>
        </span>
        <SettingsStatus kind={props.status.kind} label={props.status.label} />
      </a>
    </div>
  );
}

function RunningAutomation(props: { owner: CurrentWorkProps; job: CronCompactJob }) {
  const target = createMemo(() => automationTarget(props.owner, props.job.id));
  return (
    <NowLink
      href={target().href}
      onOpen={() => props.owner.navigate("cron", { search: target().search })}
      data={{ "data-now-automation": props.job.id, "data-now-state": "running" }}
      title={automationTitle(props.job).title}
      detail={t("activity.currentWork.automation")}
      status={{ kind: "running", label: t("activity.status.running") }}
    />
  );
}

function FinishedItem(props: { owner: CurrentWorkProps; item: JustFinished; nowMs: number }) {
  const target = createMemo(() => {
    const item = props.item;
    if (item.kind === "automation") {
      const automation = automationTarget(props.owner, item.job.id);
      return {
        href: automation.href,
        open: () => props.owner.navigate("cron", { search: automation.search }),
      };
    }
    const session = sessionTarget(
      props.owner,
      item.row.key,
      item.row,
      item.row.agentId ?? undefined,
    );
    return session
      ? {
          href: session.href,
          open: () => props.owner.navigate(session.face, session.options),
        }
      : null;
  });
  const title = () =>
    props.item.kind === "automation"
      ? automationTitle(props.item.job).title
      : resolveSessionDisplayName(props.item.row.key, props.item.row);
  const when = () => formatTimeAgo(Math.max(0, props.nowMs - props.item.atMs));
  return (
    <Show when={target()}>
      {(link) => (
        <NowLink
          href={link().href}
          onOpen={link().open}
          data={{
            "data-just-finished":
              props.item.kind === "automation" ? props.item.job.id : props.item.row.key,
          }}
          title={title()}
          detail={
            props.item.kind === "automation"
              ? t("activity.currentWork.automationFinished", { time: when() })
              : t("activity.currentWork.finished", { time: when() })
          }
          status={
            props.item.failed
              ? { kind: "danger", label: t("activity.history.outcome.failed") }
              : { kind: "ok", label: t("activity.status.done") }
          }
        />
      )}
    </Show>
  );
}

export function renderCurrentWork(props: CurrentWorkProps) {
  const request = createMemo(() => props.read);
  // Readiness may lag while live rows and scope retirement continue immediately.
  const read = createDeferred(() => request()?.promise);
  const agentLabels = createMemo(() => {
    const labels = new Map<string, string>();
    for (const [name, agents] of Map.groupBy(props.agents ?? [], (agent) =>
      normalizeAgentLabel(agent),
    )) {
      for (const { id } of agents) {
        labels.set(id, agents.length > 1 && name !== id ? `${name} (${id})` : name);
      }
    }
    return labels;
  });
  const entries = createMemo(() => buildNowEntries(props.result?.sessions ?? [], props.roster));
  const automations = createMemo(() => runningAutomations(props.automations ?? []));
  const working = () => entries().length > 0 || automations().length > 0;
  const finishedAt = () => readVisibleTime(60_000);
  const justFinished = createMemo(() =>
    working() || !props.connected || !props.result || props.incomplete
      ? []
      : buildJustFinished(props.roster ?? [], props.automations ?? [], finishedAt()),
  );
  const message = (error: boolean) =>
    error
      ? t("activity.currentWork.loadFailed")
      : working()
        ? null
        : !props.connected
          ? t("activity.currentWork.disconnected")
          : !props.result || props.incomplete
            ? t("activity.currentWork.loading")
            : t("activity.currentWork.empty");
  function feedback(error: boolean, pending: boolean) {
    return message(error) ? (
      <div class="activity-current-work__feedback" role="status">
        <span>{message(error)}</span>
        {error ? (
          <button
            type="button"
            class="btn btn--sm"
            disabled={!props.connected || pending}
            onClick={() => props.onRetry()}
          >
            {t("common.retry")}
          </button>
        ) : undefined}
      </div>
    ) : undefined;
  }
  function Content(view: { pending: boolean }) {
    return (
      <section
        class="activity-current-work"
        aria-label={t("activity.currentWork.title")}
        aria-busy={props.loading || view.pending ? "true" : "false"}
      >
        <div class="settings-group activity-current-work__rows">
          <Loading on={request()} fallback={feedback(false, true)}>
            <Errored fallback={() => feedback(true, false)}>
              {(latest(read), feedback(Boolean(props.error), props.loading || isPending(read)))}
            </Errored>
          </Loading>
          <For each={entries()} keyed={(entry) => entry.identity}>
            {(entry) => (
              <CurrentSession
                owner={props}
                entry={entry()}
                agentLabel={agentLabels().get(entry().row?.agentId ?? entry().agentId ?? "")}
              />
            )}
          </For>
          <For each={automations()} keyed={(job) => job.id}>
            {(job) => <RunningAutomation owner={props} job={job()} />}
          </For>
          {props.result?.hasMore && entries().length > 0 ? (
            <div class="activity-current-work__feedback">
              {t("activity.currentWork.limit", {
                count: String(props.result.sessions.length),
                total: String(props.result.totalCount ?? props.result.sessions.length),
              })}
            </div>
          ) : undefined}
        </div>
        <Show when={justFinished().length > 0}>
          <section
            class="activity-current-work__finished"
            aria-label={t("activity.currentWork.justFinished")}
          >
            <h3 class="settings-section__heading">{t("activity.currentWork.justFinished")}</h3>
            <div class="settings-group activity-current-work__rows">
              <For each={justFinished()} keyed={(item) => item.identity}>
                {(item) => <FinishedItem owner={props} item={item()} nowMs={finishedAt()} />}
              </For>
            </div>
          </section>
        </Show>
      </section>
    );
  }
  return (
    <Loading fallback={<Content pending />}>
      <Content pending={isPending(read)} />
    </Loading>
  );
}
