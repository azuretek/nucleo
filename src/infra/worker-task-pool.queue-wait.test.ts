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
    name: "Queue wait pool",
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

describe("worker task queue wait", () => {
  it("keeps a task queued and starts it when capacity frees, reporting both states", async () => {
    const pool = createPool();
    const counters = new Int32Array(new SharedArrayBuffer(8));
    const states: string[] = [];
    const active = pool.run({ label: "active", counters: counters.buffer, wait: true }, {});
    await expect.poll(() => Atomics.load(counters, 0)).toBe(1);
    const queued = pool.run(
      { label: "queued" },
      {
        queueWaitMs: 5_000,
        timeoutMs: 60_000,
        onQueued: () => states.push("queued"),
        onStarted: () => states.push("started"),
      },
    );
    await delay(30);
    // Still waiting, and it has said so.
    expect(states).toEqual(["queued"]);
    release(counters);
    await active;
    await expect(queued).resolves.toMatchObject({ label: "queued" });
    // It started by itself, without a resubmission.
    expect(states).toEqual(["queued", "started"]);
  });

  it("cancels a queued task at once without starting it", async () => {
    const pool = createPool();
    const counters = new Int32Array(new SharedArrayBuffer(8));
    const active = pool.run({ label: "active", counters: counters.buffer, wait: true }, {});
    await expect.poll(() => Atomics.load(counters, 0)).toBe(1);
    const controller = new AbortController();
    const states: string[] = [];
    const queued = pool.run(
      { label: "queued" },
      {
        queueWaitMs: 60_000,
        signal: controller.signal,
        onQueued: () => states.push("queued"),
        onStarted: () => states.push("started"),
      },
    );
    await delay(20);
    const startedAt = performance.now();
    controller.abort();
    await expect(queued).rejects.toBeInstanceOf(WorkerTaskError);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    release(counters);
    await active;
    expect(states).toEqual(["queued"]);
  });

  it("fails a genuine stuck queue wait as overloaded, not timed out", async () => {
    const pool = createPool();
    const counters = new Int32Array(new SharedArrayBuffer(8));
    const active = pool.run({ label: "active", counters: counters.buffer, wait: true }, {});
    await expect.poll(() => Atomics.load(counters, 0)).toBe(1);
    const error = await pool
      .run({ label: "queued" }, { queueWaitMs: 40, timeoutMs: 60_000 })
      .catch((e: unknown) => e);
    release(counters);
    await active;
    expect(error).toBeInstanceOf(WorkerTaskError);
    const failure = error as WorkerTaskError;
    expect(failure.code).toBe("overloaded");
    expect(failure.message).toContain("waited too long to start");
    expect(failure.runMs).toBe(0);
  });
});
