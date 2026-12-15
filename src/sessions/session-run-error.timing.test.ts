import { describe, expect, it } from "vitest";
import { WorkerTaskError } from "../infra/worker-task-error.js";
import { readWorkerTaskFailureTiming } from "./session-run-error.js";

function workerBusy() {
  return new WorkerTaskError("worker task did not start in time", "overloaded", {
    pool: "Session model context",
    queuedMs: 15_001,
    runMs: 0,
  });
}

describe("worker failure timing", () => {
  it("reads the pool and queue/run split from a typed worker failure", () => {
    expect(readWorkerTaskFailureTiming(workerBusy())).toEqual({
      pool: "Session model context",
      queuedMs: 15_001,
      runMs: 0,
    });
  });

  it("keeps the timing when the failure is wrapped in a cause chain", () => {
    // The dispatch path rewraps errors; the receipt must still name the pool.
    const wrapped = new Error("chat send failed", { cause: workerBusy() });
    expect(readWorkerTaskFailureTiming(wrapped)).toMatchObject({
      pool: "Session model context",
      queuedMs: 15_001,
      runMs: 0,
    });
  });

  it("reads the timing back from a failure that arrived as text", () => {
    // Lifecycle events carry the failure as a string; the receipt must still name the pool.
    expect(readWorkerTaskFailureTiming(String(workerBusy()))).toEqual({
      pool: "Session model context",
      queuedMs: 15_001,
      runMs: 0,
    });
    expect(
      readWorkerTaskFailureTiming(
        new Error(
          "worker task capacity reached [readers 64/64] (pool=Session history admission, queued 0 ms, running 0 ms)",
        ),
      ),
    ).toEqual({ pool: "Session history admission", queuedMs: 0, runMs: 0 });
  });

  it("has no timing for text without the worker timing suffix", () => {
    expect(readWorkerTaskFailureTiming("worker task timed out")).toBeUndefined();
  });

  it("has no timing for a failure that did not come from a worker", () => {
    expect(readWorkerTaskFailureTiming(new Error("something else"))).toBeUndefined();
  });
});
