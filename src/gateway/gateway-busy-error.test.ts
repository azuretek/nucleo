import { describe, expect, it } from "vitest";
import { SupersededHistoryReadError } from "../config/sessions/session-history-read-sharing.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { gatewayStartBusyError, resolveGatewayBusyError } from "./gateway-busy-error.js";
import { resolveSessionHistoryUnavailable } from "./session-history-error.js";
import { workerCapacityErrorShape } from "./worker-overload-error.js";

const queued = new WorkerTaskError("worker task did not start in time", "overloaded", {
  timing: { pool: "Session history", queuedMs: 5_004, runMs: 0 },
});
const stopped = new WorkerTaskError("worker task timed out", "timeout", {
  timing: { pool: "Session model context", queuedMs: 1_200, runMs: 60_000 },
});
const databaseBusy = Object.assign(new Error("database is locked"), { errcode: 5 });

describe("busy answers say why", () => {
  // A pool that refuses work at its own admission names itself, but the work never queued or ran.
  const refused = new WorkerTaskError(
    "worker task capacity reached [pendingReaders]",
    "overloaded",
    {
      timing: { pool: "Session history admission", queuedMs: 0, runMs: 0 },
    },
  );

  it("says a pool was full rather than that refused work waited", () => {
    expect(workerCapacityErrorShape(refused, "chat.history")).toMatchObject({
      code: "UNAVAILABLE",
      retryable: true,
      message:
        "The gateway is busy: Session history admission is full and did not accept the work. Please try again.",
      details: {
        method: "chat.history",
        reason: "worker_queue",
        pool: "Session history admission",
      },
    });
    expect(resolveSessionHistoryUnavailable(refused)).toEqual({
      message:
        "session history is busy: Session history admission is full and did not accept the read; try again",
      retryable: true,
      details: { reason: "worker_queue", pool: "Session history admission", queuedMs: 0, runMs: 0 },
    });
  });

  it("says a history read waited in the worker queue and never started", () => {
    expect(resolveSessionHistoryUnavailable(queued)).toEqual({
      message:
        "session history is busy: the read waited 5 s behind other reads and did not start; try again",
      retryable: true,
      details: { reason: "worker_queue", pool: "Session history", queuedMs: 5_004, runMs: 0 },
    });
  });

  it("keeps the old answer for a failure that carries no timing", () => {
    expect(resolveSessionHistoryUnavailable(new WorkerTaskError("anything", "overloaded"))).toEqual(
      { message: "session history is busy; retry shortly", retryable: true },
    );
    expect(resolveSessionHistoryUnavailable(new WorkerTaskError("anything", "timeout"))).toEqual({
      message: "session history read timed out; retry shortly",
      retryable: true,
    });
  });

  it("does not offer a retry to a read a newer read replaced", () => {
    expect(resolveSessionHistoryUnavailable(new SupersededHistoryReadError())).toMatchObject({
      retryable: false,
      details: { reason: "superseded" },
    });
  });

  it("says a history read was stopped by its run deadline, not its queue", () => {
    expect(resolveSessionHistoryUnavailable(stopped)).toMatchObject({
      message: "session history read ran for 60 s after waiting 1 s and was stopped; try again",
      details: { reason: "worker_timeout", runMs: 60_000 },
    });
  });

  it("names the pool and the run time of work stopped by its deadline", () => {
    expect(resolveGatewayBusyError(stopped, "chat.send")).toMatchObject({
      code: "UNAVAILABLE",
      retryable: true,
      message:
        "The gateway is busy: Session model context work ran for 60 s after waiting 1 s and was stopped. Please try again.",
      details: {
        method: "chat.send",
        reason: "worker_timeout",
        pool: "Session model context",
        runMs: 60_000,
      },
    });
  });

  it("names the pool and the queue time of work that never started", () => {
    expect(workerCapacityErrorShape(queued, "chat.history")).toMatchObject({
      code: "UNAVAILABLE",
      retryable: true,
      message:
        "The gateway is busy: Session history work waited 5 s and did not start. Please try again.",
      details: { method: "chat.history", reason: "worker_queue", queuedMs: 5_004 },
    });
    // A refusal from the pending caps carries no timing and keeps its familiar answer.
    expect(
      workerCapacityErrorShape(new WorkerTaskError("capacity", "overloaded"), "sessions.patch"),
    ).toMatchObject({
      message: "The Gateway is busy; retry shortly",
      retryable: true,
      details: { method: "sessions.patch", reason: "worker_queue" },
    });
  });

  it("tells a busy database from a busy worker and a busy gateway", () => {
    expect(resolveGatewayBusyError(databaseBusy)).toMatchObject({
      retryable: true,
      details: { reason: "database" },
    });
    expect(resolveSessionHistoryUnavailable(databaseBusy)).toMatchObject({
      retryable: true,
      details: { reason: "database" },
    });
    expect(resolveGatewayBusyError(queued)).toMatchObject({ details: { reason: "worker_queue" } });
    expect(gatewayStartBusyError()).toMatchObject({
      code: "UNAVAILABLE",
      retryable: true,
      details: { reason: "gateway_busy" },
    });
    expect(resolveGatewayBusyError(new Error("something else"))).toBeUndefined();
    expect(
      resolveGatewayBusyError(new WorkerTaskError("worker failed", "unavailable")),
    ).toBeUndefined();
  });
});
