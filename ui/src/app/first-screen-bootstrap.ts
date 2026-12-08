import type { RouterState } from "@openclaw/uirouter";
import type { ConnectionBootstrapCoordinator } from "./connection-bootstrap.ts";

/** Bounds how long a slow first screen can hold the shell's background reads. */
export const FIRST_SCREEN_BACKGROUND_DEADLINE_MS = 4_000;

type FirstScreenClient = { whenRequestsSettled?: () => Promise<void> };

type FirstScreenGateway<TClient extends FirstScreenClient | null> = {
  readonly snapshot: { readonly phase: string; readonly client: TClient };
  subscribe: (
    listener: (snapshot: { readonly phase: string; readonly client: TClient }) => void,
  ) => () => void;
};

type FirstScreenRouter = {
  getState: () => Pick<RouterState, "status" | "matches" | "pendingMatches">;
  subscribe: (listener: () => void) => () => unknown;
};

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
 * answered, and the browser has painted. The chat route keeps its own gate, which
 * waits for the selected transcript instead.
 */
export function holdBackgroundUntilFirstScreen<TClient extends FirstScreenClient | null>(params: {
  coordinator: Pick<ConnectionBootstrapCoordinator, "setFirstScreenPending">;
  gateway: FirstScreenGateway<TClient>;
  router: FirstScreenRouter;
  afterPaint?: (callback: () => void) => void;
  deadlineMs?: number;
}): () => void {
  const afterPaint = params.afterPaint ?? afterNextPaint;
  let released = false;
  let settling = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const stops: Array<() => unknown> = [];
  const stop = () => {
    clearTimeout(deadline);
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
    if (released || settling) {
      return;
    }
    const state = params.router.getState();
    const match = state.pendingMatches[0] ?? state.matches[0];
    if (match?.routeId === "chat") {
      release();
      return;
    }
    const committed =
      state.pendingMatches.length === 0 && state.status !== "idle" && state.status !== "loading";
    if (!committed || params.gateway.snapshot.phase !== "connected") {
      return;
    }
    settling = true;
    const settled = params.gateway.snapshot.client?.whenRequestsSettled?.() ?? Promise.resolve();
    void settled.then(
      () => afterPaint(release),
      () => afterPaint(release),
    );
  };
  params.coordinator.setFirstScreenPending(true);
  deadline = setTimeout(release, params.deadlineMs ?? FIRST_SCREEN_BACKGROUND_DEADLINE_MS);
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
