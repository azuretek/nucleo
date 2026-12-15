import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import { workerTaskPoolEntrypoints } from "./worker-task-pool-runtime.test-support.js";
import { WorkerTaskError, WorkerTaskPool } from "./worker-task-pool.js";
import type { PoolFixtureInput, PoolFixtureResult } from "./worker-task-pool.test-support.js";

const workerUrl = resolveRuntimeWorkerUrl(workerTaskPoolEntrypoints.worker);
const pools: WorkerTaskPool<PoolFixtureInput, PoolFixtureResult>[] = [];

function createPool() {
  const pool = new WorkerTaskPool<PoolFixtureInput, PoolFixtureResult>({
    workerUrl,
    name: "Queue budget pool",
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

describe("worker task queue budget", () => {
  it("fails a task that cannot start within its queue budget as busy, not timed out", async () => {
    const pool = createPool();
    const counters = new Int32Array(new SharedArrayBuffer(8));
    const active = pool.run({ label: "active", counters: counters.buffer, wait: true }, {});
    await expect.poll(() => Atomics.load(counters, 0)).toBe(1);
    const startedAt = performance.now();
    const error = await pool
      .run({ label: "queued" }, { queueTimeoutMs: 50, timeoutMs: 60_000 })
      .catch((e: unknown) => e);
    const elapsedMs = performance.now() - startedAt;
    release(counters);
    await active;
    expect(error).toBeInstanceOf(WorkerTaskError);
    const failure = error as WorkerTaskError;
    expect(failure.code).toBe("overloaded");
    expect(failure.message).toContain("did not start");
    expect(failure.pool).toBe("Queue budget pool");
    expect(failure.queuedMs).toBeGreaterThanOrEqual(40);
    expect(failure.runMs).toBe(0);
    // Fails within its queue budget, not its 60 s execution budget.
    expect(elapsedMs).toBeLessThan(5_000);
  });

  it("names its pool when it refuses a task at capacity", async () => {
    const pool = new WorkerTaskPool<PoolFixtureInput, PoolFixtureResult>({
      workerUrl,
      name: "Queue budget pool",
      maxWorkers: 1,
      maxPendingTasks: 1,
    });
    pools.push(pool);
    const counters = new Int32Array(new SharedArrayBuffer(8));
    const active = pool.run({ label: "active", counters: counters.buffer, wait: true }, {});
    await expect.poll(() => Atomics.load(counters, 0)).toBe(1);
    const error = await pool.run({ label: "refused" }, {}).catch((e: unknown) => e);
    release(counters);
    await active;
    expect(error).toBeInstanceOf(WorkerTaskError);
    const failure = error as WorkerTaskError;
    expect(failure.code).toBe("overloaded");
    // The refusal kind and the pool both survive into the logged message.
    expect(failure.message).toContain("worker task capacity reached");
    expect(failure.message).toContain("pool=Queue budget pool");
  });

  it("starts the execution deadline when the task starts, not when it was queued", async () => {
    const pool = createPool();
    const first = new Int32Array(new SharedArrayBuffer(8));
    const second = new Int32Array(new SharedArrayBuffer(8));
    const active = pool.run({ label: "active", counters: first.buffer, wait: true }, {});
    await expect.poll(() => Atomics.load(first, 0)).toBe(1);
    // Queued 300 ms behind the active task, then runs 150 ms of its 400 ms budget.
    const queued = pool.run(
      { label: "queued", counters: second.buffer, wait: true },
      { queueTimeoutMs: 5_000, timeoutMs: 400 },
    );
    await delay(300);
    release(first);
    await active;
    await expect.poll(() => Atomics.load(second, 0)).toBe(1);
    await delay(150);
    release(second);
    await expect(queued).resolves.toMatchObject({ label: "queued" });
  });
});
