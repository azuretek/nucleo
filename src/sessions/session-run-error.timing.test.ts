import { describe, expect, it } from "vitest";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { readWorkerTaskFailureTiming } from "./session-run-error.js";

function workerBusy() {
  return new WorkerTaskError("worker task did not start in time", "timeout", {
    timing: { pool: "Session model context", queuedMs: 15_001, runMs: 0 },
  });
}

describe("worker failure timing", () => {
  it("reads the pool and the queue and run split from a typed failure inside a wrapper", () => {
    const wrapped = new AggregateError(
      [new Error("cleanup failed"), new Error("turn stopped", { cause: workerBusy() })],
      "turn failed",
    );
    expect(readWorkerTaskFailureTiming(wrapped)).toEqual({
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
          "worker task capacity reached [readers 128/128] (pool=Session history admission, queued 0 ms, running 0 ms)",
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
