import {
  pruneAccountUsageInDatabase,
  readAccountUsageInDatabase,
  recordAccountUsageInDatabase,
  type AccountUsageQuery,
  type AccountUsageRecord,
} from "./account-usage.kernel.js";
import { runOpenClawStateWriteTransaction } from "./openclaw-state-db.js";
import type { WorkerOperationHandlers } from "./worker-operation-registry.js";

export const accountUsageOperations = {
  "accountUsage.read": (input: AccountUsageQuery, { open }) =>
    readAccountUsageInDatabase(open().db, input),
  "accountUsage.record": (input: AccountUsageRecord, { open, stateOptions }) =>
    runOpenClawStateWriteTransaction(
      (current) => recordAccountUsageInDatabase(current.db, input),
      { database: open(), ...stateOptions() },
      { operationLabel: "account-usage.record" },
    ),
  "accountUsage.prune": (input: { beforeMs: number }, { open, stateOptions }) =>
    runOpenClawStateWriteTransaction(
      (current) => pruneAccountUsageInDatabase(current.db, input.beforeMs),
      { database: open(), ...stateOptions() },
      { operationLabel: "account-usage.prune" },
    ),
} satisfies WorkerOperationHandlers;
