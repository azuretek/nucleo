import { channel } from "node:diagnostics_channel";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import { workerTaskPoolEntrypoints } from "./worker-task-pool-runtime.test-support.js";
import { WorkerTaskError, WorkerTaskPool } from "./worker-task-pool.js";
import type { PoolFixtureInput, PoolFixtureResult } from "./worker-task-pool.test-support.js";

const workerUrl = resolveRuntimeWorkerUrl(workerTaskPoolEntrypoints.worker);
const pools: WorkerTaskPool<PoolFixtureInput, PoolFixtureResult>[] = [];
const completions: Record<string, unknown>[] = [];
const record = (message: unknown) => {
  if (typeof message === "object" && message !== null && "pool" in message) {
    completions.push(message as Record<string, unknown>);
  }
};

function createPool() {
  const pool = new WorkerTaskPool<PoolFixtureInput, PoolFixtureResult>({
    workerUrl,
    name: "Timing pool",
    maxWorkers: 1,
  });
  pools.push(pool);
  channel("openclaw.worker.task").subscribe(record);
  return pool;
}

function release(counters: Int32Array) {
  Atomics.store(counters, 1, 1);
  Atomics.notify(counters, 1);
}

afterEach(async () => {
  channel("openclaw.worker.task").unsubscribe(record);
  completions.splice(0);
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
});

describe("worker task timing", () => {
  it("names the pool and reports queue time for a task that timed out waiting", async () => {
    const pool = createPool();
    const counters = new Int32Array(new SharedArrayBuffer(8));
    const active = pool.run({ label: "active", counters: counters.buffer, wait: true }, {});
    await expect.poll(() => Atomics.load(counters, 0)).toBe(1);
    const error = await pool.run({ label: "queued" }, { timeoutMs: 50 }).catch((e: unknown) => e);
    release(counters);
    await active;
    expect(error).toBeInstanceOf(WorkerTaskError);
    const failure = error as WorkerTaskError;
    expect(failure.code).toBe("timeout");
    expect(failure.pool).toBe("Timing pool");
    expect(failure.queuedMs).toBeGreaterThanOrEqual(40);
    expect(failure.runMs).toBe(0);
    expect(failure.message).toContain("pool=Timing pool");
    expect(completions).toContainEqual(
      expect.objectContaining({ pool: "Timing pool", outcome: "failed", errorCode: "timeout" }),
    );
  });

  it("reports run time, not queue time, for a task that timed out while running", async () => {
    const pool = createPool();
    const counters = new Int32Array(new SharedArrayBuffer(8));
    const error = await pool
      .run({ label: "stuck", counters: counters.buffer, wait: true }, { timeoutMs: 50 })
      .catch((e: unknown) => e);
    release(counters);
    expect(error).toBeInstanceOf(WorkerTaskError);
    const failure = error as WorkerTaskError;
    expect(failure.pool).toBe("Timing pool");
    expect(failure.queuedMs).toBeLessThan(40);
    expect(failure.runMs).toBeGreaterThanOrEqual(40);
  });
});
