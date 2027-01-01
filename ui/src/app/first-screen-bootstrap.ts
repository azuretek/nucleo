import type { RouteMatch, RouterState } from "@openclaw/uirouter";
import { isSessionRouteId } from "../app-route-paths.ts";
import type { ConnectionBootstrapCoordinator } from "./connection-bootstrap.ts";
import type { ControlUiReadinessOutlet } from "./control-ui-readiness.ts";
import { ROUTES_DRAWN_FROM_SHELL_READS } from "./route-first-screen-calls.ts";

/** Bounds how long a slow first screen can hold the shell's background reads. */
export const FIRST_SCREEN_BACKGROUND_DEADLINE_MS = 4_000;

type FirstScreenClient = {
  readonly connectionGeneration?: number;
  whenRequestsSettled?: () => Promise<void>;
};

type FirstScreenGateway<TClient extends FirstScreenClient | null> = {
  readonly snapshot: { readonly phase: string; readonly client: TClient; readonly hello?: unknown };
  subscribe: (
    listener: (snapshot: { readonly phase: string; readonly client: TClient }) => void,
  ) => () => void;
};

/** The hold reads a match's route and data, and compares the committed match by identity. */
type FirstScreenRouteMatch = Pick<RouteMatch, "routeId" | "data">;

type FirstScreenRouter = {
  getState: () => {
    readonly status: RouterState["status"];
    readonly matches: readonly FirstScreenRouteMatch[];
    readonly pendingMatches: readonly FirstScreenRouteMatch[];
  };
  subscribe: (listener: () => void) => () => unknown;
};

type FirstScreenOutlet = Pick<ControlUiReadinessOutlet, "settlePresentation">;

function isSessionRouteData(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { kind?: unknown }).kind === "session" &&
    typeof (data as { sessionKey?: unknown }).sessionKey === "string"
  );
}

const LOADING_PLACEHOLDER =
  ".skeleton, .loading-skeleton, .lazy-view-state--loading, [aria-busy='true']";

type RouteOutletRef = () => (HTMLElement & Partial<FirstScreenOutlet>) | null | undefined;

/** The routed view is drawn once it has rendered content and shows no loading placeholder. */
function routedViewDrawn(routeOutlet: RouteOutletRef): boolean {
  const outlet = routeOutlet();
  if (!outlet) {
    return typeof document === "undefined";
  }
  const rendered = outlet.getElementsByTagName("*");
  // A lazy page that has not rendered yet leaves the outlet nearly empty.
  if (rendered.length < 3) {
    return false;
  }
  for (const element of rendered) {
    if (element.matches(LOADING_PLACEHOLDER)) {
      return false;
    }
  }
  return true;
}

/** The outlet's own commit contract: true once its current destination is on screen. */
function settleRoutedPresentation(routeOutlet: RouteOutletRef): Promise<boolean> {
  const outlet = routeOutlet();
  return typeof outlet?.settlePresentation === "function"
    ? outlet.settlePresentation()
    : Promise.resolve(true);
}

function whenDrawn(isDrawn: () => boolean, callback: () => void): () => void {
  if (isDrawn() || typeof MutationObserver === "undefined") {
    callback();
    return () => undefined;
  }
  const observer = new MutationObserver(() => {
    if (isDrawn()) {
      observer.disconnect();
      callback();
    }
  });
  observer.observe(document, { attributes: true, childList: true, subtree: true });
  return () => observer.disconnect();
}

/** Runs once the browser has painted the frame this call was made in. */
export function afterNextPaint(callback: () => void): void {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => setTimeout(callback, 0));
    return;
  }
  setTimeout(callback, 0);
}

/**
 * Holds background bootstrap work (the sidebar roster, approvals, update status,
 * session groups) while a non-chat route's first screen is drawn: the route has
 * committed, the Gateway is connected, the reads that screen sent have answered,
 * the outlet has committed it, the browser has painted, and the routed view shows
 * no loading placeholder. A deadline bounds the hold. A chat route that names its
 * session is handed to the coordinator's transcript priority instead, and a route
 * drawn from those background reads releases them at once while work queued to run
 * after the first screen still waits for that screen to be drawn. A chat route's
 * first screen is its transcript, so work queued after it waits for the pane too.
 */
export function holdBackgroundUntilFirstScreen<TClient extends FirstScreenClient | null>(params: {
  coordinator: Pick<
    ConnectionBootstrapCoordinator,
    "setForegroundScreen" | "setFirstScreenDrawn" | "handFirstScreenToPane"
  >;
  gateway: FirstScreenGateway<TClient>;
  router: FirstScreenRouter;
  /** Installs transcript priority before this hold hands a chat route to its pane. */
  beforeChatHandoff?: () => void;
  /** The shell's routed outlet; absent until the shell mounts. */
  routeOutlet?: RouteOutletRef;
  afterPaint?: (callback: () => void) => void;
  isDrawn?: () => boolean;
  settlePresentation?: () => Promise<boolean>;
  deadlineMs?: number;
}): () => void {
  const afterPaint = params.afterPaint ?? afterNextPaint;
  const routeOutlet: RouteOutletRef = params.routeOutlet ?? (() => null);
  const isDrawn = params.isDrawn ?? (() => routedViewDrawn(routeOutlet));
  const settlePresentation =
    params.settlePresentation ?? (() => settleRoutedPresentation(routeOutlet));
  let released = false;
  let intentGeneration = 0;
  let currentIntent: (() => boolean) | null = null;
  let stopDrawing: (() => void) | null = null;
  const stops: Array<() => unknown> = [];
  const routeIdOf = (state: ReturnType<FirstScreenRouter["getState"]>) =>
    (state.pendingMatches[0] ?? state.matches[0])?.routeId ?? "";
  // A screen drawn from the shell's own background reads cannot hold them.
  const heldScreenOf = (state: ReturnType<FirstScreenRouter["getState"]>) => {
    const routeId = routeIdOf(state);
    return ROUTES_DRAWN_FROM_SHELL_READS.has(routeId) ? null : routeId;
  };
  params.coordinator.setFirstScreenDrawn(false);
  params.coordinator.setForegroundScreen(heldScreenOf(params.router.getState()));
  const deadline = setTimeout(
    () => release(),
    params.deadlineMs ?? FIRST_SCREEN_BACKGROUND_DEADLINE_MS,
  );
  const retireIntent = () => {
    intentGeneration += 1;
    currentIntent = null;
    stopDrawing?.();
    stopDrawing = null;
  };
  const stop = () => {
    clearTimeout(deadline);
    retireIntent();
    for (const unsubscribe of stops.splice(0)) {
      unsubscribe();
    }
  };
  const release = () => {
    if (released) {
      return;
    }
    released = true;
    stop();
    params.coordinator.setForegroundScreen(null);
    params.coordinator.setFirstScreenDrawn(true);
  };
  const check = () => {
    if (released) {
      return;
    }
    const state = params.router.getState();
    const match = state.pendingMatches[0] ?? state.matches[0];
    // A chat route that names its session waits on its transcript pane instead.
    // A bare chat route is still resolving its session and is held like any screen.
    if (isSessionRouteId(match?.routeId) && isSessionRouteData(match?.data)) {
      params.beforeChatHandoff?.();
      params.coordinator.handFirstScreenToPane();
      release();
      return;
    }
    if (currentIntent?.()) {
      return;
    }
    retireIntent();
    params.coordinator.setForegroundScreen(heldScreenOf(state));
    const committed =
      state.pendingMatches.length === 0 && state.status !== "idle" && state.status !== "loading";
    if (!committed || params.gateway.snapshot.phase !== "connected") {
      return;
    }
    const generation = intentGeneration;
    const client = params.gateway.snapshot.client;
    const connectionGeneration = client?.connectionGeneration;
    const hello = params.gateway.snapshot.hello;
    const committedMatch = state.matches[0];
    const isCurrent = () => {
      const route = params.router.getState();
      const gateway = params.gateway.snapshot;
      return (
        !released &&
        intentGeneration === generation &&
        gateway.phase === "connected" &&
        gateway.client === client &&
        client?.connectionGeneration === connectionGeneration &&
        gateway.hello === hello &&
        route.pendingMatches.length === 0 &&
        route.status !== "idle" &&
        route.status !== "loading" &&
        route.matches[0] === committedMatch
      );
    };
    currentIntent = isCurrent;
    const draw = () => {
      if (!isCurrent()) {
        return;
      }
      afterPaint(() => {
        if (!isCurrent()) {
          return;
        }
        const cancelDraw = whenDrawn(isDrawn, () => {
          if (isCurrent()) {
            release();
          }
        });
        if (released) {
          cancelDraw();
        } else {
          stopDrawing = cancelDraw;
        }
      });
    };
    const presented = () => {
      if (!isCurrent()) {
        return;
      }
      void settlePresentation().then(draw, draw);
    };
    const settled = client?.whenRequestsSettled?.() ?? Promise.resolve();
    void settled.then(presented, presented);
  };
  stops.push(params.router.subscribe(check), params.gateway.subscribe(check));
  check();
  return () => {
    stop();
    if (!released) {
      released = true;
      params.coordinator.setForegroundScreen(null);
      params.coordinator.setFirstScreenDrawn(true);
    }
  };
}
