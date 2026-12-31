/** Coordinates automatic Control UI bootstrap work for one Gateway connection epoch. */
import { createDeferredCore } from "../../../src/shared/deferred.js";

export type ConnectionBootstrapCoordinator = ReturnType<
  typeof createConnectionBootstrapCoordinator
>;

const MAX_CONNECTION_BOOTSTRAP_CONCURRENCY = 2;

type QueuedBootstrapTask = {
  promise: Promise<void>;
  background: boolean;
  afterFirstScreen: boolean;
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
 *
 * A route drawn from the shell's background reads releases them before its
 * screen is drawn, so work that must never reach the wire before a first screen
 * waits for that screen itself: it runs only once the screen is drawn and the
 * background hold has lifted.
 *
 * A chat route's first screen is its transcript, so once the first-screen hold
 * hands a chat route to its pane, that screen counts as drawn only when the
 * foreground pane reports ready, which it does after the transcript has painted.
 */
export function createConnectionBootstrapCoordinator() {
  let client: object | null = null;
  let active = 0;
  let foregroundRoute: string | null | undefined = null;
  let foregroundPane:
    | { owner: object; sessionKey: string; client: object | null; ready: boolean }
    | undefined;
  let foregroundScreen: string | null = null;
  // No first-screen hold installed means nothing is waiting to be drawn.
  let firstScreenDrawn = true;
  // Set when a chat route's first screen is handed to its transcript pane.
  let firstScreenAwaitsPane = false;
  const tasks = new Map<string | object, QueuedBootstrapTask>();
  const foregroundPending = () =>
    foregroundScreen !== null ||
    (foregroundRoute !== null &&
      (!foregroundPane?.ready ||
        foregroundPane.client !== client ||
        foregroundPane.sessionKey !== foregroundRoute));

  const firstScreenReady = () => {
    if (firstScreenAwaitsPane && !foregroundPending()) {
      // The handed-off screen is drawn once; a later session switch holds nothing new.
      firstScreenAwaitsPane = false;
    }
    return firstScreenDrawn && !firstScreenAwaitsPane;
  };

  const drain = () => {
    // The map owns both ordering and deduplication; route prerequisites can pass held bulk jobs.
    for (const [key, task] of tasks) {
      if (!client || active >= MAX_CONNECTION_BOOTSTRAP_CONCURRENCY) {
        return;
      }
      if (
        task.started ||
        (foregroundPending() && task.background) ||
        (task.afterFirstScreen && !firstScreenReady())
      ) {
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
    /** Holds work queued to run after the first screen until that screen is drawn. */
    setFirstScreenDrawn(this: void, drawn: boolean) {
      firstScreenDrawn = drawn;
      drain();
    },
    /**
     * Hands the first screen to the chat route's transcript pane: work queued to
     * run after the first screen waits until the foreground pane is ready.
     */
    handFirstScreenToPane(this: void) {
      firstScreenAwaitsPane = true;
      drain();
    },
    get firstScreenDrawn() {
      return firstScreenReady();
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
      /** afterFirstScreen work is background work that also waits for the first screen to be drawn. */
      options?: { background?: boolean; afterFirstScreen?: boolean },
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
        background: options?.background === true || options?.afterFirstScreen === true,
        afterFirstScreen: options?.afterFirstScreen === true,
      });
      drain();
      return completion.promise;
    },
  };
}
