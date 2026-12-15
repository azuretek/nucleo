import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { WorkerTaskError, workerTaskTiming } from "./worker-task-error.js";
import type { OwnedWorkerTaskOptions, Task } from "./worker-task-pool.types.js";

/** A task given a start budget runs its execution deadline from dispatch, not from enqueue. */
export function resolveWorkerTaskDeadlineStart<Input>(
  options: OwnedWorkerTaskOptions<Input>,
): OwnedWorkerTaskOptions<Input> {
  return options.queueTimeoutMs !== undefined && options.timeoutFrom === undefined
    ? { ...options, timeoutFrom: "dispatch" }
    : { ...options };
}

/**
 * At enqueue: a task that is still waiting for a worker when its start budget runs out fails at
 * once as a retryable `overloaded` error naming the pool and the time it waited, instead of
 * holding its caller in the queue until its execution deadline.
 */
export function armWorkerTaskQueueBudget<Input, Output>(
  pool: string,
  task: Task<Input, Output>,
  cancel: (error: WorkerTaskError) => void,
): void {
  const budget = task.options.queueTimeoutMs;
  if (budget === undefined) {
    return;
  }
  task.queueTimer = setTimeout(
    () => {
      task.queueTimer = undefined;
      if (task.done || task.startedAt !== undefined) {
        return;
      }
      cancel(
        new WorkerTaskError("worker task did not start in time", "overloaded", {
          timing: workerTaskTiming(pool, task),
        }),
      );
    },
    resolveTimerTimeoutMs(budget, 5_000),
  );
}

/** At dispatch or settlement: a started or finished task no longer has a start budget. */
export function clearWorkerTaskQueueBudget<Input, Output>(task: Task<Input, Output>): void {
  if (task.queueTimer !== undefined) {
    clearTimeout(task.queueTimer);
    task.queueTimer = undefined;
  }
}
