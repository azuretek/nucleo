import type { RouterState } from "@openclaw/uirouter";
import type { ConnectionBootstrapCoordinator } from "./connection-bootstrap.ts";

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

type FirstScreenRouter = {
  getState: () => Pick<RouterState, "status" | "matches" | "pendingMatches">;
  subscribe: (listener: () => void) => () => unknown;
};

function isSessionRouteData(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { kind?: unknown }).kind === "session" &&
    typeof (data as { sessionKey?: unknown }).sessionKey === "string"
  );
}

const LOADING_PLACEHOLDER = ".skeleton, .loading-skeleton, [aria-busy='true']";

/** The routed view is drawn once it has rendered content and shows no loading placeholder. */
function routedViewDrawn(): boolean {
  if (typeof document === "undefined") {
    return true;
  }
  const outlet = document.querySelector("openclaw-router-outlet");
  // A lazy page element that has not rendered yet is the only element under the outlet.
  return Boolean(
    outlet &&
    outlet.getElementsByTagName("*").length >= 3 &&
    !outlet.querySelector(LOADING_PLACEHOLDER),
  );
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

function afterNextPaint(callback: () => void): void {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => setTimeout(callback, 0));
    return;
  }
  setTimeout(callback, 0);
}

/**
 * Holds background bootstrap work (the sidebar roster, approvals, update status,
 * session groups) until the first screen of a non-chat route is drawn: the route
 * has committed, the Gateway is connected, the reads that screen sent have
 * answered, the browser has painted, and the routed view shows no loading
 * placeholder. A deadline bounds the hold. The chat route keeps its own gate,
 * which waits for the selected transcript instead.
 */
export function holdBackgroundUntilFirstScreen<TClient extends FirstScreenClient | null>(params: {
  coordinator: Pick<ConnectionBootstrapCoordinator, "setFirstScreenPending">;
  gateway: FirstScreenGateway<TClient>;
  router: FirstScreenRouter;
  /** Installs transcript priority before this gate hands a cached chat to its owner. */
  beforeChatHandoff?: () => void;
  afterPaint?: (callback: () => void) => void;
  isDrawn?: () => boolean;
  deadlineMs?: number;
}): () => void {
  const afterPaint = params.afterPaint ?? afterNextPaint;
  const isDrawn = params.isDrawn ?? routedViewDrawn;
  let released = false;
  let intentGeneration = 0;
  let currentIntent: (() => boolean) | null = null;
  let stopDrawing: (() => void) | null = null;
  const stops: Array<() => unknown> = [];
  params.coordinator.setFirstScreenPending(true);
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
    params.coordinator.setFirstScreenPending(false);
  };
  const check = () => {
    if (released) {
      return;
    }
    const state = params.router.getState();
    const match = state.pendingMatches[0] ?? state.matches[0];
    // A chat route that names its session waits on its transcript gate instead.
    // A bare chat route is still resolving its session and is held like any screen.
    if (match?.routeId === "chat" && isSessionRouteData(match.data)) {
      params.beforeChatHandoff?.();
      release();
      return;
    }
    if (currentIntent?.()) {
      return;
    }
    retireIntent();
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
    const settled = client?.whenRequestsSettled?.() ?? Promise.resolve();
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
    void settled.then(draw, draw);
  };
  const unsubscribeRouter = params.router.subscribe(check);
  const unsubscribeGateway = params.gateway.subscribe(check);
  stops.push(unsubscribeRouter, unsubscribeGateway);
  if (released) {
    stop();
  } else {
    check();
  }
  return () => {
    stop();
    if (!released) {
      released = true;
      params.coordinator.setFirstScreenPending(false);
    }
  };
}
