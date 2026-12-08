import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { createWorkerTaskTimingError, type WorkerTaskError } from "./worker-task-error.js";
import type { Task } from "./worker-task-pool.types.js";

type CancelTask = (error: WorkerTaskError) => void;

/** The run deadline: a task still running when it passes is cancelled as timed out. */
export function armWorkerTaskTimeout<Input, Output>(
  pool: string,
  task: Task<Input, Output>,
  timeoutMs: number,
  cancel: CancelTask,
): void {
  clearTimeout(task.timer);
  task.timer = setTimeout(
    () => cancel(createWorkerTaskTimingError(pool, task, "worker task timed out", "timeout")),
    resolveTimerTimeoutMs(timeoutMs, 60_000),
  );
}

/** At enqueue: a task with a start budget fails fast as busy; otherwise its deadline starts now. */
export function armWorkerTaskQueueDeadline<Input, Output>(
  pool: string,
  task: Task<Input, Output>,
  cancel: CancelTask,
): void {
  const { queueTimeoutMs, timeoutMs } = task.options;
  if (queueTimeoutMs !== undefined) {
    task.timer = setTimeout(
      () =>
        cancel(
          createWorkerTaskTimingError(
            pool,
            task,
            "worker task did not start in time",
            "overloaded",
          ),
        ),
      resolveTimerTimeoutMs(queueTimeoutMs, 5_000),
    );
  } else if (timeoutMs !== undefined) {
    armWorkerTaskTimeout(pool, task, timeoutMs, cancel);
  }
}

/** At dispatch: a task that had a start budget gets its whole run deadline from its start. */
export function armWorkerTaskRunDeadline<Input, Output>(
  pool: string,
  task: Task<Input, Output>,
  cancel: CancelTask,
): void {
  if (task.options.queueTimeoutMs === undefined) {
    return;
  }
  clearTimeout(task.timer);
  task.timer = undefined;
  if (task.options.timeoutMs !== undefined) {
    armWorkerTaskTimeout(pool, task, task.options.timeoutMs, cancel);
  }
}
