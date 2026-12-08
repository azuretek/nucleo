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
      .then((value) => (order.push(value.label), value));
    const foreground = pool
      .run({ label: "foreground" }, { priority: "foreground" })
      .then((value) => (order.push(value.label), value));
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
      .then((value) => (order.push(value.label), value));
    const second = pool
      .run({ label: "second" }, { priority: "foreground" })
      .then((value) => (order.push(value.label), value));
    release(counters);
    await active;
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
  });

  it("never overtakes a task that has already started", async () => {
    const pool = createPool();
    const counters = new Int32Array(new SharedArrayBuffer(8));
    const order: string[] = [];
    const active = pool
      .run({ label: "active", counters: counters.buffer, wait: true }, {})
      .then((value) => (order.push(value.label), value));
    await expect.poll(() => Atomics.load(counters, 0)).toBe(1);
    const foreground = pool
      .run({ label: "foreground" }, { priority: "foreground" })
      .then((value) => (order.push(value.label), value));
    expect(order).toEqual([]);
    release(counters);
    await Promise.all([active, foreground]);
    expect(order).toEqual(["active", "foreground"]);
  });
});
