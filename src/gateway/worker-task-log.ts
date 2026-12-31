import { channel } from "node:diagnostics_channel";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { FILE_LOG_WORKER_POOL_NAME } from "../logging/logger-file-io.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getGatewayRequestLogContext } from "./request-log-context.js";

/** A task that waited and ran this long is worth a line at info level. */
export const SLOW_WORKER_TASK_MS = 1_000;

const workerTaskLog = createSubsystemLogger("worker/task");
let subscribed = false;

function roundMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : undefined;
}

/** Turns one `openclaw.worker.task` completion into a structured log line. */
export function logWorkerTaskCompletion(message: unknown): void {
  if (!isRecord(message) || message.pool === FILE_LOG_WORKER_POOL_NAME) {
    return;
  }
  const queueMs = roundMs(message.queueMs) ?? 0;
  const runMs = (roundMs(message.preparationMs) ?? 0) + (roundMs(message.runMs) ?? 0);
  const failed = message.outcome === "failed";
  const slow = queueMs + runMs >= SLOW_WORKER_TASK_MS;
  const level = failed ? "warn" : slow ? "info" : "debug";
  if (level === "debug" && !workerTaskLog.isEnabled("debug")) {
    return;
  }
  const request = getGatewayRequestLogContext();
  const meta: Record<string, unknown> = {
    pool: typeof message.pool === "string" ? message.pool : message.worker,
    outcome: failed ? (message.errorCode ?? "failed") : "ok",
    queueMs,
    runMs,
    pendingTasks: message.pendingTasks,
    activeTasks: message.activeTasks,
    ...(request
      ? {
          method: request.method,
          conn: request.connId,
          ...(request.sessionKey ? { session: request.sessionKey } : {}),
        }
      : {}),
  };
  workerTaskLog[level](failed ? "worker task failed" : "worker task finished", meta);
}

/** Logs every worker-pool task in this process; safe to call more than once. */
export function startWorkerTaskLogging(): void {
  if (subscribed) {
    return;
  }
  subscribed = true;
  channel("openclaw.worker.task").subscribe(logWorkerTaskCompletion);
}
