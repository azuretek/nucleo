import { beforeEach, describe, expect, it, vi } from "vitest";

const logger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  isEnabled: vi.fn(() => false),
}));

vi.mock("../logging/subsystem.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logging/subsystem.js")>()),
  createSubsystemLogger: () => logger,
}));

const { logWorkerTaskCompletion } = await import("./worker-task-log.js");
const { FILE_LOG_WORKER_POOL_NAME } = await import("../logging/logger-file-io.js");
const { runWithGatewayRequestLogContext, readGatewayRequestSessionKey } =
  await import("./request-log-context.js");

beforeEach(() => {
  vi.clearAllMocks();
});

describe("worker task log", () => {
  it("logs a failed task with its pool, queue wait, run time and requesting session", () => {
    runWithGatewayRequestLogContext(
      { method: "chat.history", connId: "conn-1", sessionKey: "agent:main:example" },
      () =>
        logWorkerTaskCompletion({
          pool: "Session history",
          worker: "session-transcript.worker.js",
          outcome: "failed",
          errorCode: "timeout",
          queueMs: 58_012.4,
          preparationMs: 0,
          runMs: 0,
          pendingTasks: 3,
          activeTasks: 1,
        }),
    );
    expect(logger.warn).toHaveBeenCalledWith("worker task failed", {
      pool: "Session history",
      outcome: "timeout",
      queueMs: 58_012,
      runMs: 0,
      pendingTasks: 3,
      activeTasks: 1,
      method: "chat.history",
      conn: "conn-1",
      session: "agent:main:example",
    });
  });

  it("logs a slow task at info and a fast one only when debug is on", () => {
    logWorkerTaskCompletion({ pool: "Session history", outcome: "ok", queueMs: 900, runMs: 400 });
    expect(logger.info).toHaveBeenCalledWith(
      "worker task finished",
      expect.objectContaining({ pool: "Session history", outcome: "ok", queueMs: 900, runMs: 400 }),
    );
    logWorkerTaskCompletion({ pool: "Session history", outcome: "ok", queueMs: 1, runMs: 2 });
    expect(logger.debug).not.toHaveBeenCalled();
    logger.isEnabled.mockReturnValue(true);
    logWorkerTaskCompletion({ pool: "Session history", outcome: "ok", queueMs: 1, runMs: 2 });
    expect(logger.debug).toHaveBeenCalledOnce();
  });

  it("keeps the file-log writer's own tasks out of the log it writes", () => {
    logger.isEnabled.mockReturnValue(true);
    for (const outcome of ["failed", "ok"]) {
      logWorkerTaskCompletion({
        pool: FILE_LOG_WORKER_POOL_NAME,
        outcome,
        queueMs: 900,
        runMs: 400,
      });
      logWorkerTaskCompletion({ pool: FILE_LOG_WORKER_POOL_NAME, outcome, queueMs: 1, runMs: 2 });
    }
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.debug).not.toHaveBeenCalled();
  });

  it("reads the session a request targets", () => {
    expect(readGatewayRequestSessionKey({ sessionKey: " agent:main:a " })).toBe("agent:main:a");
    expect(readGatewayRequestSessionKey({ key: "agent:main:b" })).toBe("agent:main:b");
    expect(readGatewayRequestSessionKey({ sessionKey: 4 })).toBeUndefined();
    expect(readGatewayRequestSessionKey(undefined)).toBeUndefined();
  });
});
