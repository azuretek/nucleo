import { AsyncLocalStorage } from "node:async_hooks";

/** Which history worker a read uses: the foreground one users wait on, or the maintenance one. */
export type SessionHistoryReadLane = "foreground" | "maintenance";

const storage = new AsyncLocalStorage<SessionHistoryReadLane>();

/** Background work reads history on the maintenance worker, so it never queues ahead of users. */
export function runOnSessionHistoryMaintenanceLane<T>(run: () => T): T {
  return storage.run("maintenance", run);
}

export function resolveSessionHistoryReadLane(): SessionHistoryReadLane {
  return storage.getStore() ?? "foreground";
}
