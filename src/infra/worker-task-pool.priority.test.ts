import { afterEach, describe, expect, it } from "vitest";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import { workerTaskPoolEntrypoints } from "./worker-task-pool-runtime.test-support.js";
import { WorkerTaskPool } from "./worker-task-pool.js";
import type { PoolFixtureInput, PoolFixtureResult } from "./worker-task-pool.test-support.js";

const workerUrl = resolveRuntimeWorkerUrl(workerTaskPoolEntrypoints.worker);
const pools: WorkerTaskPool<PoolFixtureInput, PoolFixtureResult>[] = [];

function createPool() {
  const pool = new WorkerTaskPool<PoolFixtureInput, PoolFixtureResult>({
    workerUrl,
    name: "Priority pool",
    maxWorkers: 1,
  });
  pools.push(pool);
  return pool;
}

function release(counters: Int32Array) {
  Atomics.store(counters, 1, 1);
  Atomics.notify(counters, 1);
}

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
});

describe("worker task priority", () => {
  it("starts foreground work ahead of already queued background work", async () => {
    const pool = createPool();
    const counters = new Int32Array(new SharedArrayBuffer(8));
    const order: string[] = [];
    const active = pool.run({ label: "active", counters: counters.buffer, wait: true }, {});
    await expect.poll(() => Atomics.load(counters, 0)).toBe(1);
    // Background queues first, then a foreground turn arrives.
    const background = pool
      .run({ label: "background" }, {})
      .then((value) => {
        order.push(value.label);
        return value;
      });
    const foreground = pool
      .run({ label: "foreground" }, { priority: "foreground" })
      .then((value) => {
        order.push(value.label);
        return value;
      });
    release(counters);
    await active;
    await Promise.all([background, foreground]);
    // The foreground turn starts as soon as the worker frees; FIFO held within each class.
    expect(order).toEqual(["foreground", "background"]);
  });

  it("keeps FIFO among foreground tasks", async () => {
    const pool = createPool();
    const counters = new Int32Array(new SharedArrayBuffer(8));
    const order: string[] = [];
    const active = pool.run({ label: "active", counters: counters.buffer, wait: true }, {});
    await expect.poll(() => Atomics.load(counters, 0)).toBe(1);
    const first = pool
      .run({ label: "first" }, { priority: "foreground" })
      .then((value) => {
        order.push(value.label);
        return value;
      });
    const second = pool
      .run({ label: "second" }, { priority: "foreground" })
      .then((value) => {
        order.push(value.label);
        return value;
      });
    release(counters);
    await active;
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
  });

  it("does not starve background work under sustained foreground arrivals", async () => {
    const pool = createPool();
    const counters = new Int32Array(new SharedArrayBuffer(8));
    const order: string[] = [];
    const active = pool.run({ label: "active", counters: counters.buffer, wait: true }, {});
    await expect.poll(() => Atomics.load(counters, 0)).toBe(1);
    const background = pool
      .run({ label: "background" }, {})
      .then((value) => {
        order.push(value.label);
        return value;
      });
    const foreground = Array.from({ length: 10 }, (_, index) =>
      pool
        .run({ label: `foreground-${index}` }, { priority: "foreground" })
        .then((value) => {
        order.push(value.label);
        return value;
      }),
    );
    release(counters);
    await active;
    await Promise.all([background, ...foreground]);
    // The bounded streak admits the waiting background task after eight foreground starts.
    expect(order.slice(0, 8)).toEqual(Array.from({ length: 8 }, (_, i) => `foreground-${i}`));
    expect(order[8]).toBe("background");
    expect(order.slice(9)).toEqual(["foreground-8", "foreground-9"]);
  });

  it("releases queued input custody when a queued task is cancelled", async () => {
    const pool = createPool();
    const counters = new Int32Array(new SharedArrayBuffer(8));
    const active = pool.run({ label: "active", counters: counters.buffer, wait: true }, {});
    await expect.poll(() => Atomics.load(counters, 0)).toBe(1);
    const controller = new AbortController();
    const queued = pool.run(
      { label: "queued" },
      { priority: "foreground", signal: controller.signal, timeoutMs: 60_000 },
    );
    expect(pool.getSnapshot().pendingTasks).toBe(2);
    controller.abort();
    await expect(queued).rejects.toBeInstanceOf(Error);
    // The cancelled queued task released its admission; only the active task remains.
    expect(pool.getSnapshot().pendingTasks).toBe(1);
    release(counters);
    await active;
    expect(pool.getSnapshot().pendingTasks).toBe(0);
  });

  it("never overtakes a task that has already started", async () => {
    const pool = createPool();
    const counters = new Int32Array(new SharedArrayBuffer(8));
    const order: string[] = [];
    const active = pool
      .run({ label: "active", counters: counters.buffer, wait: true }, {})
      .then((value) => {
        order.push(value.label);
        return value;
      });
    await expect.poll(() => Atomics.load(counters, 0)).toBe(1);
    const foreground = pool
      .run({ label: "foreground" }, { priority: "foreground" })
      .then((value) => {
        order.push(value.label);
        return value;
      });
    expect(order).toEqual([]);
    release(counters);
    await Promise.all([active, foreground]);
    expect(order).toEqual(["active", "foreground"]);
  });
});
