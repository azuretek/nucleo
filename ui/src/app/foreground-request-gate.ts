/** Holds off-screen Gateway calls while the first chat transcript is being fetched and drawn. */
import { createDeferredCore } from "../../../src/shared/deferred.js";

/**
 * The calls the chat route's first screen needs. Everything else (roster, config, profile,
 * presence, models, cron, approvals) waits until the transcript is drawn, so the transcript
 * request leaves right after the handshake and its answer is not drawn behind other work.
 */
export const CHAT_FOREGROUND_METHODS: ReadonlySet<string> = new Set([
  "sessions.resolve",
  "sessions.messages.subscribe",
  "sessions.messages.unsubscribe",
  "chat.startup",
  "chat.history",
]);

/** Bounds the hold when the transcript never becomes ready, for example after a failed read. */
export const FOREGROUND_REQUEST_HOLD_MAX_MS = 4_000;

export type GatewayRequestGate = {
  /** Undefined when the call may leave now; otherwise resolves when it may leave. */
  hold: (method: string) => Promise<void> | undefined;
};

export type ForegroundRequestGate = GatewayRequestGate & {
  release: () => void;
  readonly released: boolean;
};

export function createForegroundRequestGate(params: {
  armed: boolean;
  foregroundMethods?: ReadonlySet<string>;
  maxHoldMs?: number;
  setTimer?: (callback: () => void, ms: number) => unknown;
}): ForegroundRequestGate {
  const foregroundMethods = params.foregroundMethods ?? CHAT_FOREGROUND_METHODS;
  const maxHoldMs = params.maxHoldMs ?? FOREGROUND_REQUEST_HOLD_MAX_MS;
  const setTimer = params.setTimer ?? ((callback, ms) => globalThis.setTimeout(callback, ms));
  let released = !params.armed;
  let timerStarted = false;
  const opened = createDeferredCore();
  const release = () => {
    if (!released) {
      released = true;
      opened.resolve();
    }
  };
  return {
    get released() {
      return released;
    },
    release,
    hold(method) {
      if (released || foregroundMethods.has(method)) {
        return undefined;
      }
      // The bound starts with the first held call, which follows the handshake.
      if (!timerStarted) {
        timerStarted = true;
        setTimer(release, maxHoldMs);
      }
      return opened.promise;
    },
  };
}
