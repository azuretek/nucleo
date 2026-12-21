/** The stop timeout a supervisor that the gateway cannot inspect declares for it, such as a container runtime. */
export const STOP_TIMEOUT_ENV = "OPENCLAW_STOP_TIMEOUT_MS";

/** Below this a gateway has no room to drain at all, so a smaller value is taken for a mistake. */
const MIN_STOP_TIMEOUT_MS = 1_000;

export type StopTimeoutOverride = {
  stop: { timeoutMs: number; source: string } | null;
  warning?: string;
};

/**
 * Reads `OPENCLAW_STOP_TIMEOUT_MS`: the milliseconds the gateway's supervisor waits after SIGTERM before it kills
 * the process. A container runtime enforces such a deadline but cannot be asked for it from inside, so whoever
 * creates the container states it here. An unusable value is ignored with a warning rather than guessed at.
 */
export function readStopTimeoutOverride(env: NodeJS.ProcessEnv): StopTimeoutOverride {
  const raw = env[STOP_TIMEOUT_ENV]?.trim();
  if (!raw) {
    return { stop: null };
  }
  const timeoutMs = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(timeoutMs)) {
    return {
      stop: null,
      warning: `${STOP_TIMEOUT_ENV}=${JSON.stringify(raw)} is not a whole number of milliseconds, so it is ignored.`,
    };
  }
  if (timeoutMs < MIN_STOP_TIMEOUT_MS) {
    return {
      stop: null,
      warning: `${STOP_TIMEOUT_ENV}=${timeoutMs} is under ${MIN_STOP_TIMEOUT_MS}ms, which leaves no time to drain, so it is ignored.`,
    };
  }
  return { stop: { timeoutMs, source: STOP_TIMEOUT_ENV } };
}
