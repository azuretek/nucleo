/** Coordinates automatic Control UI bootstrap work for one Gateway connection epoch. */
import { createDeferredCore } from "../../../src/shared/deferred.js";

export type ConnectionBootstrapCoordinator = ReturnType<
  typeof createConnectionBootstrapCoordinator
>;

const MAX_CONNECTION_BOOTSTRAP_CONCURRENCY = 2;
/**
 * Nothing usable waits beyond an imperceptible moment: the held chrome is released once the
 * first load has left the main thread idle this long in total, waiting with nothing to draw.
 */
export const CHROME_IDLE_GRACE_MS = 150;
/** Marked at the first idle time a held first load counts, where the grace starts to run. */
export const CHROME_IDLE_START_MARK = "openclaw:first-load-chrome-idle";
/** Marked when the held chrome is released, with the idle time counted until then. */
export const CHROME_RELEASE_MARK = "openclaw:first-load-chrome-release";
/** Where idle callbacks are unavailable, a timer slice that fires on time found the thread free. */
const IDLE_SLICE_MS = 16;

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
  // On a chat route's first load the opened transcript draws before the sidebar and the
  // pane's header and composer.
  let chromeHeld = false;
  let releaseScheduled = false;
  const chromeWaiters = new Set<() => void>();
  // The hold pays only while the transcript draws and competes for the main thread. Before the
  // transcript data is in hand there is nothing to compete with, so idle time is bounded.
  let historyInHand = false;
  let idleMs = 0;
  let idleExpectedAt = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let idleCallback: number | undefined;
  const stopIdleAccounting = () => {
    clearTimeout(idleTimer);
    idleTimer = undefined;
    if (idleCallback !== undefined) {
      cancelIdleCallback(idleCallback);
      idleCallback = undefined;
    }
  };
  const countIdle = (ms: number) => {
    if (!chromeHeld || historyInHand) {
      return;
    }
    if (idleMs === 0 && ms > 0) {
      performance.mark(CHROME_IDLE_START_MARK);
    }
    idleMs += ms;
    if (idleMs >= CHROME_IDLE_GRACE_MS) {
      releaseChrome();
    } else {
      scheduleIdleAccounting();
    }
  };
  const scheduleIdleAccounting = () => {
    stopIdleAccounting();
    if (typeof requestIdleCallback === "function") {
      idleCallback = requestIdleCallback((deadline) => {
        idleCallback = undefined;
        countIdle(deadline.didTimeout ? 0 : Math.max(1, deadline.timeRemaining()));
      });
      return;
    }
    idleExpectedAt = Date.now() + IDLE_SLICE_MS;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      countIdle(Date.now() - idleExpectedAt <= IDLE_SLICE_MS / 2 ? IDLE_SLICE_MS : 0);
    }, IDLE_SLICE_MS);
  };
  const releaseChrome = () => {
    if (!chromeHeld) {
      return;
    }
    chromeHeld = false;
    performance.mark(CHROME_RELEASE_MARK, { detail: { idleMs, historyInHand } });
    stopIdleAccounting();
    for (const waiter of chromeWaiters) {
      waiter();
    }
    chromeWaiters.clear();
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
      if (sessionKey === null) {
        // No transcript has the first screen's priority, so there is nothing to draw first.
        releaseChrome();
      }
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
    holdChrome(this: void) {
      releaseScheduled = false;
      historyInHand = false;
      idleMs = 0;
      chromeHeld = true;
      scheduleIdleAccounting();
    },
    releaseChrome(this: void) {
      releaseChrome();
    },
    /**
     * The route's pane has drawn its ready transcript. Ready alone means the history is
     * committed, which can be seconds before its rows are laid out on a slow device; the
     * held chrome follows the paint of the drawn rows.
     */
    transcriptDrawn(this: void, owner?: object) {
      // Only the pane that holds the route's first screen draws the transcript that counts.
      if (owner !== undefined && owner !== foregroundPane?.owner) {
        return;
      }
      if (chromeHeld && !releaseScheduled) {
        releaseScheduled = true;
        afterPaint(releaseChrome);
      }
    },
    get chromeHeld() {
      return chromeHeld;
    },
    /**
     * Calls waiter when a held sidebar is released, never synchronously: a caller reads
     * chromeHeld for the current state, so no reactive write happens while it renders.
     */
    onChromeRelease(this: void, waiter: () => void): () => void {
      if (!chromeHeld) {
        return () => undefined;
      }
      chromeWaiters.add(waiter);
      return () => chromeWaiters.delete(waiter);
    },
    setForegroundPane(
      this: void,
      owner: object,
      state: { sessionKey: string; client: object | null; ready: boolean } | null,
    ) {
      if (state && (foregroundRoute === undefined || state.sessionKey === foregroundRoute)) {
        foregroundPane = {
          owner,
          sessionKey: state.sessionKey,
          client: state.client,
          ready: state.ready,
        };
        // Once the transcript data is in hand, the hold lasts only while it draws.
        if (state.ready && !historyInHand) {
          historyInHand = true;
          stopIdleAccounting();
        }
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
