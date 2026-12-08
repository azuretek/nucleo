import type { DatabaseSync } from "node:sqlite";
import { executeSqliteQueryTakeFirstSync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import {
  assertTransactionUsable,
  runSqliteImmediateTransactionSync,
} from "../../infra/sqlite-transaction.js";
import type { SqliteWorkerBackend } from "../../infra/sqlite-worker-contract.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "../../state/openclaw-state-db-contract.js";
import {
  backfillBranchNavigationChunk,
  backfillBranchNavigationSinceChunk,
  readBranchNavigationScope,
  recordBranchNavigationVerified,
  type BranchNavigationCursor,
  type BranchNavigationMark,
  type BranchNavigationScope,
} from "./session-branch-navigation.js";
import {
  deleteOrphanedTranscriptIndexRowsInTransaction,
  listSessionsNeedingTranscriptIndexReconcile,
} from "./session-transcript-index.js";
import {
  appendPreparedSessionTranscriptProjectionChunkInTransaction,
  claimPreparedSessionTranscriptProjectionInTransaction,
  deletePreparedSessionTranscriptProjectionChunkInTransaction,
  finalizePreparedSessionTranscriptProjectionInTransaction,
  type PreparedSessionTranscriptProjectionMetadata,
} from "./session-transcript-projection-rebuild.js";

export type TranscriptProjectionPublicationOperations = {
  preflight: { input: undefined; output: boolean };
  navigationChunk: {
    input: { cursor?: BranchNavigationCursor; sessionId?: string };
    output: BranchNavigationCursor | null;
  };
  navigationScope: { input: undefined; output: BranchNavigationScope };
  navigationSinceChunk: { input: { afterRowid: number }; output: number | null };
  navigationRecord: { input: { mark: BranchNavigationMark }; output: null };
  claim: {
    input: { plan: PreparedSessionTranscriptProjectionMetadata; claimId: number };
    output: boolean;
  };
  deleteChunk: {
    input: Parameters<typeof deletePreparedSessionTranscriptProjectionChunkInTransaction>[1];
    output: ReturnType<typeof deletePreparedSessionTranscriptProjectionChunkInTransaction>;
  };
  appendChunk: {
    input: Parameters<typeof appendPreparedSessionTranscriptProjectionChunkInTransaction>[1];
    output: boolean;
  };
  finalize: {
    input: { plan: PreparedSessionTranscriptProjectionMetadata; claimId: number };
    output: { finalized: boolean; sessionKey?: string };
  };
  sweep: { input: undefined; output: null };
};

/** The canonical agent executor lends its connection for each bounded publication. */
export function bindSqliteWorkerBackend(
  _input: undefined,
  context: {
    databasePath: string;
    database: DatabaseSync;
    admit(stage: "transaction" | "commit"): void;
  },
): SqliteWorkerBackend<TranscriptProjectionPublicationOperations> {
  const db = context.database;
  return {
    execute(command) {
      return runSqliteImmediateTransactionSync(
        db,
        () => {
          context.admit("transaction");
          switch (command.type) {
            case "preflight":
              // Navigation completeness is the reconcile owner's: probing it here read every
              // transcript row while this transaction held the write lock.
              deleteOrphanedTranscriptIndexRowsInTransaction(db);
              return listSessionsNeedingTranscriptIndexReconcile(db).length > 0;
            case "navigationChunk":
              return backfillBranchNavigationChunk(
                db,
                command.input.cursor,
                command.input.sessionId,
              );
            case "navigationScope":
              return readBranchNavigationScope(db);
            case "navigationSinceChunk":
              return backfillBranchNavigationSinceChunk(db, command.input.afterRowid);
            case "navigationRecord":
              recordBranchNavigationVerified(db, command.input.mark);
              return null;
            case "claim":
              return claimPreparedSessionTranscriptProjectionInTransaction(
                db,
                command.input.plan,
                command.input.claimId,
              );
            case "deleteChunk":
              return deletePreparedSessionTranscriptProjectionChunkInTransaction(db, command.input);
            case "appendChunk":
              return appendPreparedSessionTranscriptProjectionChunkInTransaction(db, command.input);
            case "finalize": {
              const finalized = finalizePreparedSessionTranscriptProjectionInTransaction(
                db,
                command.input.plan,
                command.input.claimId,
              );
              const session = finalized
                ? executeSqliteQueryTakeFirstSync(
                    db,
                    getNodeSqliteKysely<Pick<DB, "session_windows">>(db)
                      .selectFrom("session_windows")
                      .select("session_key")
                      .where("session_id", "=", command.input.plan.sessionId),
                  )
                : undefined;
              return { finalized, ...(session ? { sessionKey: session.session_key } : {}) };
            }
            case "sweep":
              deleteOrphanedTranscriptIndexRowsInTransaction(db);
              return null;
          }
          throw new Error("Unknown transcript projection publication operation");
        },
        {
          operationLabel: `sessions.transcript-index.${command.type}`,
          busyTimeoutMs: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
          databaseLabel: context.databasePath,
          withCommit(commit) {
            context.admit("commit");
            commit();
          },
        },
      );
    },
    assertSettled() {
      assertTransactionUsable(db);
      if (db.isTransaction) {
        throw new Error("Transcript projection publication did not settle");
      }
    },
    close() {},
  };
}
