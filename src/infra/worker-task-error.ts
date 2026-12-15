/** Where a pool-raised failure happened: which pool, and how long the task waited and ran. */
export type WorkerTaskTiming = { pool: string; queuedMs: number; runMs: number };

export class WorkerTaskError extends Error {
  readonly pool?: string;
  readonly queuedMs?: number;
  readonly runMs?: number;

  constructor(
    message: string,
    readonly code: "unavailable" | "timeout" | "failed" | "overloaded",
    timing?: WorkerTaskTiming,
  ) {
    // The timing is part of the message so every log of this error names its pool.
    super(
      timing
        ? `${message} (pool=${timing.pool}, queued ${timing.queuedMs} ms, running ${timing.runMs} ms)`
        : message,
    );
    this.name = "WorkerTaskError";
    if (timing) {
      this.pool = timing.pool;
      this.queuedMs = timing.queuedMs;
      this.runMs = timing.runMs;
    }
  }
}

const WORKER_TASK_TIMING_TEXT = /\(pool=([^,()]+), queued (\d+) ms, running (\d+) ms\)/;

/**
 * Lifecycle events carry a failure as text, so read the timing back from the suffix the
 * constructor above writes. One owner for the format and its parser.
 */
export function readWorkerTaskTimingText(text: string): WorkerTaskTiming | undefined {
  const [, pool, queuedMs, runMs] = WORKER_TASK_TIMING_TEXT.exec(text) ?? [];
  return pool !== undefined && queuedMs !== undefined && runMs !== undefined
    ? { pool: pool.trim(), queuedMs: Number(queuedMs), runMs: Number(runMs) }
    : undefined;
}

/** A pool-raised failure names the pool and splits queue wait from run time. */
export function createWorkerTaskTimingError(
  pool: string,
  task: { enqueuedAt: number; startedAt?: number },
  message: string,
  code: WorkerTaskError["code"],
): WorkerTaskError {
  const now = performance.now();
  const startedAt = task.startedAt ?? now;
  return new WorkerTaskError(message, code, {
    pool,
    queuedMs: Math.round(startedAt - task.enqueuedAt),
    runMs: Math.round(now - startedAt),
  });
}
