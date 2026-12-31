import { WorkerTaskPoolCore, type WorkerRetirementReason } from "@openclaw/worker-runtime";
import { createWorkerTaskHost } from "./worker-task-host.js";
import type {
  WorkerTaskInput,
  WorkerTaskOptions,
  WorkerTaskPoolOptions,
  WorkerTaskPoolOwnerOptions,
  OwnedWorkerTaskOptions,
} from "./worker-task-pool.types.js";

export {
  readWorkerTaskTimingText,
  WorkerTaskError,
  type WorkerTaskTiming,
} from "@openclaw/worker-runtime";
export type { WorkerTaskResponse } from "./worker-task-pool.types.js";

/** Existing SDK surface; task custody remains an internal capability. */
export class WorkerTaskPool<Input, Output> {
  private readonly core: WorkerTaskPoolCore<Input, Output>;

  constructor(options: WorkerTaskPoolOptions<Output>) {
    (this as any).t462Name =
      (options as any).name ??
      String(options.workerUrl?.pathname ?? "pool")
        .split("/")
        .pop();
    this.core = new WorkerTaskPoolCore<Input, Output>(
      options,
      createWorkerTaskHost(undefined, options.workerClass),
      {
        close: (error) => this.close(error),
        getSnapshot: () => this.getSnapshot(),
      },
    );
  }

  run(input: WorkerTaskInput<Input>, options: WorkerTaskOptions<Input>): Promise<Output> {
    const t462 = (globalThis as any).__t462;
    if (!t462) {
      return this.core.run(input, options);
    }
    const name = String((this as any).t462Name);
    const start = performance.now();
    let dispatched: number | undefined;
    const wrapped = (
      typeof input === "function"
        ? (...args: unknown[]) => {
            dispatched = performance.now();
            t462("pool:" + name + ":queued", dispatched - start, true);
            return (input as any)(...args);
          }
        : input
    ) as WorkerTaskInput<Input>;
    return this.core.run(wrapped, options).then(
      (out) => {
        t462("pool:" + name + ":run", performance.now() - (dispatched ?? start), true);
        return out;
      },
      (error: unknown) => {
        t462("pool:" + name + ":run", performance.now() - (dispatched ?? start), false);
        throw error;
      },
    );
  }

  get isClosed(): boolean {
    return this.core.isClosed;
  }

  getSnapshot() {
    return this.core.getSnapshot();
  }

  retryFailedRetirements(): Promise<void> {
    return this.core.retryFailedRetirements();
  }

  rotate(): Promise<void> {
    return this.core.rotate();
  }

  close(error?: Error, reason?: WorkerRetirementReason): Promise<void> {
    return this.core.close(error, reason);
  }
}

/** Internal resource owners can retain task custody or use settled ordinary reads. */
export function createOwnedWorkerTaskPool<Input, Output>(
  options: WorkerTaskPoolOptions<Output>,
  ownerOptions?: WorkerTaskPoolOwnerOptions,
) {
  const core = new WorkerTaskPoolCore<Input, Output>(
    options,
    createWorkerTaskHost(ownerOptions, options.workerClass),
    undefined,
    ownerOptions,
  );
  return {
    run: (
      input: WorkerTaskInput<Input>,
      taskOptions: WorkerTaskOptions<Input> &
        Pick<OwnedWorkerTaskOptions<Input>, "diagnosticOperation">,
    ) => core.run(input, taskOptions),
    rotate: () => core.rotate(),
    runTask: (input: WorkerTaskInput<Input>, taskOptions: OwnedWorkerTaskOptions<Input>) =>
      core.runTask(input, taskOptions),
    startTask: (input: WorkerTaskInput<Input>, taskOptions: OwnedWorkerTaskOptions<Input>) =>
      core.startTask(input, taskOptions),
    closeResources: (key?: string) => core.startCloseResources(key).result,
    startCloseResources: (key?: string) => core.startCloseResources(key),
    startRotate: () => core.startRotate(),
    get isClosed() {
      return core.isClosed;
    },
    getSnapshot: () => core.getSnapshot(),
    close: (error?: Error) => core.close(error),
  };
}
