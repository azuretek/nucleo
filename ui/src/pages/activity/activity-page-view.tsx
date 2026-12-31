import "../../styles/tabs.css";
import "../../styles/hub-tabs.css";
import "../../styles/settings.css";
import "./run-inspector.css";
import "../../components/theme-brand-icon.css";
import "../../styles/identity-avatar.css";
import "../../styles/agent-row-chip.css";
import { createMemo, createSignal, Match, onSettled, Show, Switch } from "solid-js";
import { pathForRoute } from "../../app-route-paths.ts";
import { ShellLayoutBoundary } from "../../app/shell-layout-traits-solid.tsx";
import { HubPageHeader } from "../../components/solid/hub-page-header.tsx";
import { HubTabs } from "../../components/solid/hub-tabs.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { LoadingState } from "../../components/solid/loading-state.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { createPresenceActivityLifecycle } from "../../lib/presence-activity-lifecycle.ts";
import { projectPresencePayload } from "../../lib/presence-users.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { t, registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import {
  isUiGlobalScopeConfigured,
  resolveUiConfiguredMainKey,
  resolveUiDefaultAgentId,
} from "../../lib/sessions/session-key.ts";
import type { ActivityPageState } from "./activity-page-state.ts";
import { renderCurrentWork as CurrentWork } from "./current-work-view.tsx";
import { needsYouSource } from "./needs-you-source.ts";
import { NeedsYou } from "./needs-you-view.tsx";
import { activityLandingTab } from "./needs-you.ts";
import { renderRunInspector as RunInspector } from "./run-inspector-view.tsx";
import { ACTIVITY_SUMMARY_ENSURE_METHOD } from "./session-activity-owner.ts";
import { renderSessionActivityView as SessionActivityView } from "./session-activity-view.tsx";
import { Watching } from "./watching-view.tsx";
import "../../styles/activity.css";

registerEnglishCatalog(registerActivityEnglish);

type ActivityTab = "needs-you" | "now" | "watching" | "history";

const TAB_SEARCH: Record<ActivityTab, string> = {
  "needs-you": "?view=needs-you",
  now: "?view=now",
  watching: "?view=watching",
  history: "?view=history",
};

export function ActivityPageView(pageProps: { page: ActivityPageState }) {
  const state = () => pageProps.page.read();
  const pageRevision = () => pageProps.page.revision() + pageProps.page.agents.revision();
  const route = createMemo(() => state().routeData ?? state().presentedRoute?.data);
  const location = createMemo(() => state().routeLocation ?? state().presentedRoute?.location);
  const sessionRoute = createMemo(() => {
    const current = route();
    return current?.mode === "sessions" ? current : undefined;
  });
  const runRoute = createMemo(() => {
    const current = route();
    return current?.mode === "run" ? current : undefined;
  });
  const pending = () => !state().routeData || !state().routeLocation;
  const needsYou = projectOwner(needsYouSource(useApplication()), (source) => ({
    automations: source.automations,
    jobs: new Map(source.automations.map((job) => [job.id, job])),
    waiting: source.waitingSessionKeys,
    count: source.count,
    settled: source.settled,
  }));
  const landing = createMemo<ActivityTab | undefined>((previous) => {
    const current = route();
    if (current?.mode !== "live" || !current.landing) {
      return undefined;
    }
    return previous ?? activityLandingTab(needsYou.read());
  });
  const tab = (): ActivityTab | null => {
    const current = route();
    switch (current?.mode) {
      case "needs-you":
        return "needs-you";
      case "live":
        return current.landing ? (landing() ?? null) : "now";
      case "watching":
        return "watching";
      default:
        return "history";
    }
  };
  // A person's profile is a detail page: its own back link replaces the hub header and tabs.
  const profile = () => Boolean(sessionRoute()?.filters.personId);
  const presence = () => projectPresencePayload(state().presencePayload).users;
  const sessionHost = () => ({
    agentsList: pageProps.page.agents.read().agentsList,
    hello: state().context.gateway.snapshot.hello,
  });
  const [presentationTime, setPresentationTime] = createSignal(Date.now());
  const activityExpiry = createPresenceActivityLifecycle(presence, () =>
    setPresentationTime(Date.now()),
  );
  onSettled(() => {
    const stop = pageProps.page.subscribe(() => activityExpiry.sync());
    activityExpiry.connect();
    return () => {
      stop();
      activityExpiry.disconnect();
    };
  });
  return (
    <Show when={Boolean(route() && location())} fallback={<LoadingState />}>
      <Show
        when={!profile()}
        fallback={<ShellLayoutBoundary traits={{ hubHeader: true }}>{null}</ShellLayoutBoundary>}
      >
        <HubPageHeader
          active="activity"
          wide
          subtitle=""
          class={sessionRoute() ? "activity-feed-header" : undefined}
        />
      </Show>
      <SettingsWorkspace fillHeight>
        <Show when={route()?.mode !== "run" && !profile()}>
          <HubTabs
            {...{
              id: "activity-mode",
              active: tab(),
              tabs: [
                {
                  value: "needs-you",
                  label: t("activity.tabs.needsYou"),
                  count: needsYou.read().count || null,
                },
                { value: "now", label: t("activity.tabs.now") },
                { value: "watching", label: t("activity.tabs.watching") },
                { value: "history", label: t("activity.tabs.history") },
              ],
              ariaLabel: t("activity.runInspector.activityView"),
              panelId: "activity-mode-panel",
              class: "activity-mode-tabs",
              variant: "sub",
              onSelect: (selected: ActivityTab) =>
                state().context.navigate("activity", { search: TAB_SEARCH[selected] }),
            }}
          />
        </Show>
        <div
          id="activity-mode-panel"
          role={route()?.mode === "run" || profile() ? undefined : "tabpanel"}
          aria-labelledby={
            route()?.mode === "run" || profile() || tab() === null
              ? undefined
              : `activity-mode-tab-${tab()}`
          }
        >
          <Switch>
            <Match when={route()?.mode === "sessions"}>
              <SessionActivityView
                filters={{
                  ...(sessionRoute()?.filters ?? {
                    personId: null,
                    query: "",
                    time: "7d" as const,
                    kind: "all" as const,
                  }),
                  personId:
                    state().sessionActivity.resolvedPersonId ??
                    sessionRoute()?.filters.personId ??
                    null,
                }}
                searchInputValue={new URLSearchParams(location()?.search).get("q") ?? ""}
                presenceViewers={presence()}
                presentationRevision={pageRevision() + presentationTime()}
                result={state().sessionActivity.result}
                runs={state().historyRuns}
                jobs={needsYou.read().jobs}
                waitingSessionKeys={needsYou.read().waiting}
                onLoadMoreRuns={() => pageProps.page.loadMoreHistoryRuns()}
                onRunsRetry={() => pageProps.page.retryHistoryRuns()}
                read={state().sessionActivity.read}
                loading={pending()}
                reserveProfile={
                  profile() &&
                  (state().sessionActivity.loading ||
                    state().context.gateway.snapshot.phase === "connecting")
                }
                retrying={state().sessionActivity.retrying}
                error={state().sessionActivity.error}
                denied={state().sessionActivity.denied}
                runningLimit={state().sessionActivity.runningLimit}
                runningExtras={state().sessionActivity.runningExtras}
                runningUnavailable={state().sessionActivity.runningUnavailable}
                initialReadPending={state().sessionActivity.initialReadPending}
                recentPending={state().sessionActivity.recentPending}
                runningRetrying={state().sessionActivity.runningRetrying}
                onRunningRetry={() => void state().sessionActivity.retryRunning()}
                onRetry={() => pageProps.page.syncSessionActivity("retry")}
                onSummaryRetry={
                  canCallGatewayMethod(
                    state().context.gateway.snapshot,
                    ACTIVITY_SUMMARY_ENSURE_METHOD,
                    "operator.write",
                    { requireAdvertisement: false },
                  )
                    ? (row) => state().sessionActivity.retrySummary(row)
                    : undefined
                }
                onFiltersChange={(nextFilters) =>
                  state().context.navigate(
                    "activity",
                    state().sessionActivity.locationForFilters(
                      nextFilters,
                      location()!,
                      state().context.basePath,
                      presence(),
                    ),
                  )
                }
              />
            </Match>
            <Match when={route()?.mode === "run"}>
              <Show when={!pending()} fallback={<LoadingState />}>
                <a
                  class="activity-run-inspector-back"
                  href={`${pathForRoute("activity", state().context.basePath)}${TAB_SEARCH.history}`}
                >
                  <Icon name="arrowLeft" />
                  {t("activityFeed.backToHistory")}
                </a>
                <RunInspector
                  basePath={state().context.basePath}
                  connected={state().context.gateway.snapshot.phase === "connected"}
                  state={state().runInspector}
                  request={state().inspectorRead}
                  selector={runRoute()?.selector ?? null}
                  selectorId={runRoute()?.selectorId ?? null}
                  onLoadMoreExecutions={() => pageProps.page.loadMoreInspectorPage("executions")}
                  onLoadMoreDecisions={() => pageProps.page.loadMoreInspectorPage("decisions")}
                  onRestart={() => pageProps.page.restartRunInspector()}
                  onRetry={() =>
                    pageProps.page.syncRunInspector(
                      state().context.gateway,
                      state().context.gateway.snapshot,
                      true,
                    )
                  }
                />
              </Show>
            </Match>
            <Match when={tab() === "needs-you"}>
              <div id="activity-needs-you-panel">
                <NeedsYou
                  basePath={state().context.basePath}
                  navigate={(routeId, options) => state().context.navigate(routeId, options)}
                />
              </div>
            </Match>
            <Match when={tab() === "now"}>
              <div id="activity-live-panel">
                <CurrentWork
                  agents={pageProps.page.agents.read().agentsList?.agents}
                  basePath={state().context.basePath}
                  fallbackAgentId={resolveUiDefaultAgentId(sessionHost())}
                  mainKey={resolveUiConfiguredMainKey(sessionHost())}
                  globalScope={isUiGlobalScopeConfigured(sessionHost())}
                  navigate={state().context.navigate}
                  connected={state().context.gateway.snapshot.phase === "connected"}
                  result={state().currentWork.result}
                  roster={pageProps.page.sessions.read().result?.sessions}
                  automations={needsYou.read().automations}
                  read={state().currentWork.read}
                  loading={pending() || state().currentWork.incomplete}
                  incomplete={state().currentWork.incomplete}
                  error={state().currentWork.error}
                  onRetry={() => pageProps.page.syncCurrentWork("retry")}
                />
              </div>
            </Match>
            <Match when={route()?.mode === "watching"}>
              <div id="activity-watching-panel">
                <Watching
                  basePath={state().context.basePath}
                  navigate={(routeId, options) => state().context.navigate(routeId, options)}
                />
              </div>
            </Match>
          </Switch>
        </div>
      </SettingsWorkspace>
    </Show>
  );
}
