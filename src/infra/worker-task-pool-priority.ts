import type { Task } from "./worker-task-pool.types.js";

/** Consecutive foreground starts before one queued background task is admitted. */
export const MAX_FOREGROUND_STREAK = 8;

/** Place a task in the queue: foreground ahead of background, FIFO within a class. */
export function enqueueTask<Input, Output>(
  queue: Task<Input, Output>[],
  task: Task<Input, Output>,
): void {
  if (task.options.priority !== "foreground") {
    queue.push(task);
    return;
  }
  const firstBackground = queue.findIndex((queued) => queued.options.priority !== "foreground");
  queue.splice(firstBackground === -1 ? queue.length : firstBackground, 0, task);
}

/** Choose the next queued task, bounding how long background work can wait. */
export function nextTaskIndex<Input, Output>(
  queue: ReadonlyArray<Task<Input, Output>>,
  foregroundStreak: number,
): number {
  if (foregroundStreak < MAX_FOREGROUND_STREAK) {
    return 0;
  }
  const background = queue.findIndex((task) => task.options.priority !== "foreground");
  return background === -1 ? 0 : background;
}

/** Advance the foreground streak for the task just started. */
export function advanceForegroundStreak(
  priority: Task<unknown, unknown>["options"]["priority"],
  foregroundStreak: number,
): number {
  return priority === "foreground" ? foregroundStreak + 1 : 0;
}
