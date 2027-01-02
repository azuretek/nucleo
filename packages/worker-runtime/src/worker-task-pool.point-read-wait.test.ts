import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkerLifecycle } from "./worker-lifecycle.js";
import { createWorkerComputeCapacity } from "./worker-task-capacity.js";
import type { WorkerTaskHost } from "./worker-task-host.js";
import { POINT_READ_WARM_WAIT_MS, WorkerTaskPoolCore } from "./worker-task-pool-core.js";

class FixtureWorker extends EventEmitter implements WorkerLifecycle {
  readonly inputs: Array<{ taskId: number; input: unknown }> = [];
  readonly terminate = vi.fn(async () => {
    this.threadId = -1;
    this.emit("exit", 0);
  });

  constructor(public threadId: number) {
    super();
  }

  postMessage(value: unknown) {
    assert(value !== null && typeof value === "object" && "taskId" in value && "input" in value);
    assert(typeof value.taskId === "number");
    this.inputs.push({ taskId: value.taskId, input: value.input });
  }

  reply() {
    const task = this.inputs.at(-1);
    assert(task, "No worker task was dispatched");
    this.emit("message", { taskId: task.taskId, status: "ok", value: task.input });
  }

  ref() {}
  unref() {}
  cpuUsage: WorkerLifecycle["cpuUsage"] = async () => ({ user: 0, system: 0 });
  async getHeapStatistics(): Promise<never> {
    throw new Error("unused");
  }
}

const pools: Array<WorkerTaskPoolCore<string, string>> = [];
afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
  vi.useRealTimers();
});

function createPool(shared = false) {
  const workers: FixtureWorker[] = [];
  const host: WorkerTaskHost = {
    createMemoryBudget: () => undefined,
    createWorker() {
      const worker = new FixtureWorker(workers.length + 1);
      workers.push(worker);
      return { worker };
    },
    ...(shared ? { isSharedWorker: () => true } : {}),
    serviceNativeWorkers() {},
    prepareResources: async () => {},
    releaseTemporaryDirectory: async () => {},
    captureTaskContext: () => undefined,
    receiveMessage: () => false,
    workerStarted() {},
    workerRetiring() {},
    computeCapacity: createWorkerComputeCapacity(4),
    pools: {
      register: (pool) => pool,
      async close(_pool, closures, finish) {
        await Promise.all(closures);
        await finish();
      },
    },
  };
  const pool = new WorkerTaskPoolCore<string, string>(
    { workerUrl: new URL("file:///synthetic-worker.mjs"), maxWorkers: 1, idleTimeoutMs: 0 },
    host,
  );
  pools.push(pool);
  return { pool, workers };
}

const settle = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

async function busyServedWorker(shared = false) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const { pool, workers } = createPool(shared);
  const warmUp = pool.run("warm-up", {});
  await settle();
  workers[0]!.reply();
  await expect(warmUp).resolves.toBe("warm-up");
  const busy = pool.run("busy", {});
  await settle();
  const point = pool.run("point", { pointRead: true });
  await settle();
  return { workers, busy, point };
}

it("serves an overlapping point read on the served worker when its task finishes first", async () => {
  const { workers, busy, point } = await busyServedWorker();
  expect(workers).toHaveLength(1);
  workers[0]!.reply();
  await expect(busy).resolves.toBe("busy");
  await settle();
  expect(workers[0]!.inputs.at(-1)?.input).toBe("point");
  workers[0]!.reply();
  await expect(point).resolves.toBe("point");
  await vi.advanceTimersByTimeAsync(POINT_READ_WARM_WAIT_MS);
  expect(workers).toHaveLength(1);
});

it("opens the reserve worker once the bounded wait ends behind a long task", async () => {
  const { workers, busy, point } = await busyServedWorker();
  await vi.advanceTimersByTimeAsync(POINT_READ_WARM_WAIT_MS - 1);
  expect(workers).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  await settle();
  expect(workers).toHaveLength(2);
  workers[1]!.reply();
  await expect(point).resolves.toBe("point");
  workers[0]!.reply();
  await expect(busy).resolves.toBe("busy");
});

it("opens a shared host lane for an overlapping point read without waiting", async () => {
  const { workers, busy, point } = await busyServedWorker(true);
  expect(workers).toHaveLength(2);
  workers[1]!.reply();
  await expect(point).resolves.toBe("point");
  workers[0]!.reply();
  await expect(busy).resolves.toBe("busy");
});
