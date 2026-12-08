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

  it("has no timing for a failure that did not come from a worker", () => {
    expect(readWorkerTaskFailureTiming(new Error("something else"))).toBeUndefined();
  });
});
