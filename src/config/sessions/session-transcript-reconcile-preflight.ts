import { runSqliteDeferredTransactionSync } from "../../infra/sqlite-transaction.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db.js";
import { hasPendingBranchNavigation } from "./session-branch-navigation.js";
import {
  hasOrphanedTranscriptIndexRows,
  hasSessionsNeedingTranscriptIndexReconcile,
} from "./session-transcript-index.js";
/** An uncertain read must preserve the writable owner's repair and integrity refusal. */
export function isTranscriptReconcilePreflightClean(
  options: OpenClawAgentDatabaseOptions,
): boolean {
  try {
    const pending = withOpenClawAgentDatabaseReadOnly(
      ({ db }) =>
        runSqliteDeferredTransactionSync(
          db,
          () =>
            hasSessionsNeedingTranscriptIndexReconcile(db) ||
            hasOrphanedTranscriptIndexRows(db) ||
            hasPendingBranchNavigation(db),
        ),
      options,
    );
    return pending.found && !pending.value;
  } catch {
    return false;
  }
}
