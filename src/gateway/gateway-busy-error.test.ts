import { describe, expect, it } from "vitest";
import { SupersededHistoryReadError } from "../config/sessions/session-history-read-sharing.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { gatewayStartBusyError, resolveGatewayBusyError } from "./gateway-busy-error.js";
import { resolveSessionHistoryUnavailable } from "./session-history-error.js";

const queued = new WorkerTaskError("worker task did not start in time", "overloaded", {
  pool: "Session history",
  queuedMs: 5_004,
  runMs: 0,
});
const stopped = new WorkerTaskError("worker task timed out", "timeout", {
  pool: "Session model context",
  queuedMs: 1_200,
  runMs: 60_000,
});
const databaseBusy = Object.assign(new Error("database is locked"), { errcode: 5 });

describe("busy answers say why", () => {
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
  });

  it("does not offer a retry to a read a newer read replaced", () => {
    expect(resolveSessionHistoryUnavailable(new SupersededHistoryReadError())).toMatchObject({
      retryable: false,
      details: { reason: "superseded" },
    });
  });

  it("names the pool and the run time of work stopped by its deadline", () => {
    expect(resolveGatewayBusyError(stopped)).toMatchObject({
      code: "UNAVAILABLE",
      retryable: true,
      message:
        "The gateway is busy: Session model context work ran for 60 s after waiting 1 s and was stopped. Please try again.",
      details: { reason: "worker_timeout", pool: "Session model context", runMs: 60_000 },
    });
  });

  it("tells a busy database from a busy worker and a busy gateway", () => {
    expect(resolveGatewayBusyError(databaseBusy)).toMatchObject({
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
  });
});
