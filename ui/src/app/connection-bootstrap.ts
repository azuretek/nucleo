/** Coordinates automatic Control UI bootstrap work for one Gateway connection epoch. */
import { createDeferredCore } from "../../../src/shared/deferred.js";

export type ConnectionBootstrapCoordinator = ReturnType<
  typeof createConnectionBootstrapCoordinator
>;

const MAX_CONNECTION_BOOTSTRAP_CONCURRENCY = 2;

function afterPaint(run: () => void): void {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => setTimeout(run, 0));
  } else {
    setTimeout(run, 0);
  }
}

type QueuedBootstrapTask = {
  promise: Promise<void>;
  background: boolean;
  started: boolean;
  resolve: () => void;
  run: () => Promise<unknown>;
};

/**
 * Owns the queue and clears pending work when its connection ends.
 *
 * Background work waits while the foreground destination is still being drawn:
 * a chat route until its transcript pane is ready, and any other route until its
 * first screen is drawn. Prerequisite (non-background) work always runs.
 */
export function createConnectionBootstrapCoordinator() {
  let client: object | null = null;
  let active = 0;
  let foregroundRoute: string | null | undefined = null;
  let foregroundPane:
    | { owner: object; sessionKey: string; client: object | null; ready: boolean }
    | undefined;
  let foregroundScreen: string | null = null;
  const tasks = new Map<string | object, QueuedBootstrapTask>();
  // The opened chat draws before the sidebar on a chat route's first load.
  let sidebarHeld = false;
  const sidebarWaiters = new Set<() => void>();
  const releaseSidebar = () => {
    if (!sidebarHeld) {
      return;
    }
    sidebarHeld = false;
    for (const waiter of sidebarWaiters) {
      waiter();
    }
    sidebarWaiters.clear();
  };
  const foregroundPending = () =>
    foregroundScreen !== null ||
    (foregroundRoute !== null &&
      (!foregroundPane?.ready ||
        foregroundPane.client !== client ||
        foregroundPane.sessionKey !== foregroundRoute));

  const drain = () => {
    // The map owns both ordering and deduplication; route prerequisites can pass held bulk jobs.
    for (const [key, task] of tasks) {
      if (!client || active >= MAX_CONNECTION_BOOTSTRAP_CONCURRENCY) {
        return;
      }
      if (task.started || (foregroundPending() && task.background)) {
        continue;
      }
      task.started = true;
      active++;
      const finish = () => {
        task.resolve();
        if (tasks.get(key) === task) {
          tasks.delete(key);
          active--;
          drain();
        }
      };
      try {
        void task.run().then(finish, finish);
      } catch {
        finish();
      }
    }
  };

  const reset = () => {
    client = null;
    active = 0;
    foregroundPane = undefined;
    for (const task of tasks.values()) {
      if (!task.started) {
        task.resolve();
      }
    }
    tasks.clear();
  };

  return {
    reset,
    /** Retiring a caller releases only its unstarted work, never an active slot. */
    cancelQueued(this: void, key: string | object) {
      const task = tasks.get(key);
      if (task && !task.started) {
        tasks.delete(key);
        task.resolve();
      }
    },
    get foregroundReady() {
      return !foregroundPending();
    },
    synchronize(this: void, params: { client: object | null; connected: boolean }) {
      const nextClient = params.connected ? params.client : null;
      if (!nextClient || (client && client !== nextClient)) {
        reset();
      }
      client = nextClient;
      drain();
    },
    /** Undefined is unresolved native navigation; null leaves background work unblocked. */
    setForegroundRoute(this: void, sessionKey: string | null | undefined) {
      foregroundRoute = sessionKey;
      drain();
    },
    /**
     * Names the non-chat route whose first screen is still being drawn, holding
     * background work until it is; null releases the hold.
     */
    setForegroundScreen(this: void, routeId: string | null) {
      foregroundScreen = routeId;
      drain();
    },
    get foregroundScreen() {
      return foregroundScreen;
    },
    /** Holds the sidebar's first render until the opened chat's transcript is ready. */
    holdSidebar(this: void) {
      sidebarHeld = true;
    },
    releaseSidebar(this: void) {
      releaseSidebar();
    },
    /**
     * The route's pane has drawn its ready transcript. Ready alone means the history is
     * committed, which can be seconds before its rows are laid out on a slow device; the
     * sidebar follows the paint of the drawn rows.
     */
    transcriptDrawn(this: void) {
      if (sidebarHeld) {
        afterPaint(releaseSidebar);
      }
    },
    get sidebarHeld() {
      return sidebarHeld;
    },
    /**
     * Calls waiter when a held sidebar is released, never synchronously: a caller reads
     * sidebarHeld for the current state, so no reactive write happens while it renders.
     */
    onSidebarRelease(this: void, waiter: () => void): () => void {
      if (!sidebarHeld) {
        return () => undefined;
      }
      sidebarWaiters.add(waiter);
      return () => sidebarWaiters.delete(waiter);
    },
    setForegroundPane(
      this: void,
      owner: object,
      state: { sessionKey: string; client: object | null; ready: boolean } | null,
    ) {
      if (state && (foregroundRoute === undefined || state.sessionKey === foregroundRoute)) {
        foregroundPane = { owner, ...state };
      } else if (!state && foregroundPane?.owner === owner) {
        foregroundPane = undefined;
      }
      drain();
    },
    run(
      this: void,
      key: string | object,
      task: () => Promise<unknown>,
      options?: { background?: boolean },
    ) {
      const current = tasks.get(key);
      if (current) {
        return current.promise;
      }
      const completion = createDeferredCore();
      tasks.set(key, {
        ...completion,
        run: task,
        started: false,
        background: options?.background === true,
      });
      drain();
      return completion.promise;
    },
  };
}
