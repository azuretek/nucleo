import type { Selectable } from "kysely";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import type { DB } from "../state/openclaw-state-db.generated.js";
import { createOpenClawStateSchemaEnsurer } from "../state/openclaw-state-feature-schema-ensure.js";
import type { WorkerWriteOperationContext } from "../state/worker-operation-registry.js";
import {
  beginStagingInStore,
  claimStagingInStore,
  markStagingReadyInStore,
  readStagingStatusInStore,
  removeStagingInStore,
  sweepStagingInStore,
  type ChatAttachmentStagingRow,
  type ChatAttachmentStagingState,
  type ChatAttachmentStagingStore,
} from "./chat-attachment-staging.kernel.js";

type StagingDatabase = Pick<DB, "chat_attachment_staging">;

const ensureSchema = createOpenClawStateSchemaEnsurer({
  table: "chat_attachment_staging",
  indexes: ["idx_chat_attachment_staging_owner", "idx_chat_attachment_staging_touched"],
  operationLabel: "chat.staging.schema.ensure",
});

function toRow(
  row: Selectable<StagingDatabase["chat_attachment_staging"]>,
): ChatAttachmentStagingRow {
  // SAFETY: The canonical chat_attachment_staging.state CHECK permits only these four values.
  return { ...row, state: row.state as ChatAttachmentStagingState };
}

function sqliteStore(database: EngineConnection): ChatAttachmentStagingStore {
  const db = getNodeSqliteKysely<StagingDatabase>(database);
  const table = "chat_attachment_staging" as const;
  return {
    insert: (row) => void executeSqliteQuerySync(database, db.insertInto(table).values(row)),
    get(id) {
      const row = executeSqliteQueryTakeFirstSync(
        database,
        db.selectFrom(table).selectAll().where("staged_id", "=", id),
      );
      return row ? toRow(row) : undefined;
    },
    update(id, from, patch) {
      const result = executeSqliteQuerySync(
        database,
        db
          .updateTable(table)
          .set(patch)
          .where("staged_id", "=", id)
          .where("state", "in", [...from]),
      );
      return Number(result.numAffectedRows ?? 0) > 0;
    },
    remove: (id) =>
      void executeSqliteQuerySync(database, db.deleteFrom(table).where("staged_id", "=", id)),
    reservedBytes(owner) {
      const row = executeSqliteQueryTakeFirstSync(
        database,
        db
          .selectFrom(table)
          .select((eb) =>
            eb.fn.coalesce(eb.fn.sum<number | string | null>("size_bytes"), eb.lit(0)).as("bytes"),
          )
          .where("owner", "=", owner)
          .where("state", "in", ["uploading", "ready"]),
      );
      return Number(row?.bytes ?? 0);
    },
    stale: (cutoff) =>
      executeSqliteQuerySync(
        database,
        db
          .selectFrom(table)
          .selectAll()
          .where("state", "in", ["uploading", "ready"])
          .where("touched_at_ms", "<", cutoff),
      ).rows.map(toRow),
    retired: (cutoff) =>
      executeSqliteQuerySync(
        database,
        db
          .selectFrom(table)
          .select("staged_id")
          .where("state", "in", ["claimed", "expired"])
          .where("touched_at_ms", "<", cutoff),
      ).rows.map((row) => row.staged_id),
  };
}

/** Each lifecycle step is one write transaction over the staging table. */
function inTransaction<Input, Output>(
  operationLabel: string,
  run: (store: ChatAttachmentStagingStore, input: Input) => Output,
) {
  return (input: Input, { open, stateOptions, write }: WorkerWriteOperationContext): Output => {
    ensureSchema({ database: open(), ...stateOptions() });
    return write(({ db }) => run(sqliteStore(db), input), { operationLabel });
  };
}

export const chatAttachmentStagingOperations = {
  "chatAttachmentStaging.begin": inTransaction("chat.staging.begin", beginStagingInStore),
  "chatAttachmentStaging.status": inTransaction("chat.staging.status", readStagingStatusInStore),
  "chatAttachmentStaging.remove": inTransaction("chat.staging.delete", removeStagingInStore),
  "chatAttachmentStaging.get": inTransaction("chat.staging.get", (store, input: { id: string }) =>
    store.get(input.id),
  ),
  "chatAttachmentStaging.markReady": inTransaction("chat.staging.ready", markStagingReadyInStore),
  "chatAttachmentStaging.claim": inTransaction("chat.staging.claim", claimStagingInStore),
  "chatAttachmentStaging.sweep": inTransaction("chat.staging.sweep", sweepStagingInStore),
};
