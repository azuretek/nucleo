import { runSqliteDeferredTransactionSync } from "../../infra/sqlite-transaction.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db.js";
import {
  hasOrphanedTranscriptIndexRows,
  hasSessionsNeedingTranscriptIndexReconcile,
} from "./session-transcript-index.js";
/**
 * An uncertain read must preserve the writable owner's repair and integrity refusal. Branch
 * navigation is not probed here: the reconcile owner tracks it, and its probe reads every row.
 */
export function isTranscriptReconcilePreflightClean(
  options: OpenClawAgentDatabaseOptions,
): boolean {
  try {
    const pending = withOpenClawAgentDatabaseReadOnly(
      ({ db }) =>
        runSqliteDeferredTransactionSync(
          db,
          () =>
            hasSessionsNeedingTranscriptIndexReconcile(db) || hasOrphanedTranscriptIndexRows(db),
        ),
      options,
    );
    return pending.found && !pending.value;
  } catch {
    return false;
  }
}
