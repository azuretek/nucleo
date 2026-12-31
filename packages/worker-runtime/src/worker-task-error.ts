import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import type { Slot } from "./worker-task-pool.types.js";

/** Where a pool-raised failure happened: which pool, and how long the task waited and ran. */
export type WorkerTaskTiming = { pool: string; queuedMs: number; runMs: number };

export class WorkerTaskError extends Error {
  readonly capacityAvailable?: Promise<void>;
  readonly pool?: string;
  readonly queuedMs?: number;
  readonly runMs?: number;
  readonly recheckCapacity?: () =>
    | { message: string; capacityAvailable: Promise<void> }
    | undefined;
  constructor(
    message: string,
    readonly code: "unavailable" | "timeout" | "failed" | "overloaded",
    options?: ErrorOptions &
      Pick<WorkerTaskError, "capacityAvailable" | "recheckCapacity"> & {
        timing?: WorkerTaskTiming;
      },
  ) {
    const timing = options?.timing;
    // The timing is part of the message so every log of this error names its pool.
    super(
      timing
        ? `${message} (pool=${timing.pool}, queued ${timing.queuedMs} ms, running ${timing.runMs} ms)`
        : message,
      options,
    );
    this.name = "WorkerTaskError";
    this.capacityAvailable = options?.capacityAvailable;
    this.recheckCapacity = options?.recheckCapacity;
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
  const match = WORKER_TASK_TIMING_TEXT.exec(text);
  const [pool, queuedMs, runMs] = [match?.[1], match?.[2], match?.[3]];
  return pool !== undefined && queuedMs !== undefined && runMs !== undefined
    ? { pool: pool.trim(), queuedMs: Number(queuedMs), runMs: Number(runMs) }
    : undefined;
}

/** A pool-raised failure names the pool and splits queue wait from run time. */
export function workerTaskTiming(
  pool: string,
  task: { enqueuedAt: number; startedAt?: number },
): WorkerTaskTiming {
  const now = performance.now();
  const startedAt = task.startedAt ?? now;
  return {
    pool,
    queuedMs: Math.round(startedAt - task.enqueuedAt),
    runMs: Math.round(now - startedAt),
  };
}

export function workerTaskUnavailableError<Input, Output>(
  slot: Slot<Input, Output>,
  message: string,
  cause?: unknown,
  task = slot.task,
): Error {
  const progressObserved =
    slot.ready === true ||
    task?.inputConsumed === true ||
    task?.progressNotified === true ||
    (task?.exchangeSequence ?? 0) > 0;
  const stage =
    slot.ready === false
      ? "startup"
      : task?.exchange
        ? "exchange"
        : progressObserved
          ? "running"
          : "unconfirmed";
  const detail = task?.diagnosticLabel
    ? ` [task=${task.diagnosticLabel} admittedInputBytes=${task.inputBytes} exchanges=${task.exchangeSequence} stage=${stage}]`
    : "";
  return new WorkerTaskError(message + detail, "unavailable", { cause });
}

export function workerTaskRetirementError(taskError: Error | undefined, failure: unknown): unknown {
  return taskError
    ? new AggregateError(
        [taskError, failure],
        `Worker retirement failed: ${toErrorObject(failure, "worker retirement failed").message}; task failed: ${taskError.message}`,
        { cause: failure },
      )
    : failure;
}

export function workerTaskTimeoutError(
  exchange: { name: string; sent: boolean } | undefined,
  workerUrl: URL,
  timing?: WorkerTaskTiming,
): WorkerTaskError {
  let callback = exchange?.sent === false ? exchange.name : undefined;
  if (callback === "unknown") {
    callback =
      workerUrl.protocol === "file:"
        ? workerUrl.pathname.split("/").at(-1)?.slice(0, 96) || "worker"
        : `${workerUrl.protocol} worker`;
  }
  const error = new WorkerTaskError(
    callback
      ? `worker task timed out waiting for host callback ${callback}`
      : "worker task timed out",
    "timeout",
    timing ? { timing } : undefined,
  );
  if (callback) {
    process.emitWarning(error.message, { code: "WORKER_HOST_CALLBACK_TIMEOUT" });
  }
  return error;
}
