import type { DatabaseSync } from "node:sqlite";
import { sql, type RawBuilder } from "kysely";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  prepareSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";

export type BranchNavigationCursor = { sessionId: string; seq: number };

/** Native fallback and saved rows use one projection, preserving malformed JSON rejection. */
export function branchNavigationSql(): RawBuilder<string> {
  return /* kysely-allow-raw: fixed transcript columns and JSON paths; no caller input. */ sql<string>`CASE
 WHEN transcript_events.navigation_json IS NOT NULL THEN json_extract(transcript_events.navigation_json, '$.navigation')
 WHEN json_valid(event_json) THEN json_remove(event_json,
 '$.message.content', '$.message.text', '$.message.details', '$.message.providerReplay',
 '$.data', '$.content', '$.summary') ELSE event_json END`;
}

/** Rewrite generations also fence projections left by older same-version writers. */
export function branchNavigationGenerationMatches(): RawBuilder<boolean> {
  return /* kysely-allow-raw: fixed correlated generation owner; IS retains legacy null generations. */ sql<boolean>`branch.generation IS (SELECT generation FROM transcript_rewrite_watermarks
 WHERE session_id = transcript_events.session_id)`;
}

function missingNavigation(db: DatabaseSync, sessionId?: string) {
  const query = getNodeSqliteKysely<DB>(db)
    .selectFrom("transcript_events")
    .leftJoin("transcript_branch_navigation as branch", (join) =>
      join
        .onRef("branch.session_id", "=", "transcript_events.session_id")
        .onRef("branch.seq", "=", "transcript_events.seq")
        .on(branchNavigationGenerationMatches()),
    )
    .select(["transcript_events.session_id", "transcript_events.seq"])
    .where("branch.seq", "is", null);
  return sessionId === undefined
    ? query
    : query.where("transcript_events.session_id", "=", sessionId);
}

/** A full scan of every transcript row: diagnostics and tests only, never a request or write path. */
export function hasPendingBranchNavigation(db: DatabaseSync): boolean {
  return executeSqliteQueryTakeFirstSync(db, missingNavigation(db).limit(1)) !== undefined;
}

type NavigationRow = { sessionId: string; seq: number };
const navigationWriters = new WeakMap<DatabaseSync, ReturnType<typeof prepareNavigationWriter>>();

function prepareNavigationWriter(db: DatabaseSync) {
  return prepareSqliteQuerySync<NavigationRow>(db, (parameter) => {
    const query = getNodeSqliteKysely<DB>(db);
    const sessionId = parameter((row) => row.sessionId);
    return query
      .insertInto("transcript_branch_navigation")
      .columns(["session_id", "seq", "generation", "navigation_json"])
      .expression(
        query
          .selectFrom("transcript_events")
          .select([
            "session_id",
            "seq",
            query
              .selectFrom("transcript_rewrite_watermarks")
              .select("generation")
              .where("session_id", "=", sessionId)
              .as("generation"),
            branchNavigationSql().as("navigation_json"),
          ])
          .where("session_id", "=", sessionId)
          .where(
            "seq",
            "=",
            parameter((row) => row.seq),
          ),
      )
      .onConflict((conflict) =>
        conflict.columns(["session_id", "seq"]).doUpdateSet((eb) => ({
          generation: eb.ref("excluded.generation"),
          navigation_json: eb.ref("excluded.navigation_json"),
        })),
      );
  });
}

/** Called only inside the canonical transcript mutation or publication transaction. */
export function writeBranchNavigationRow(db: DatabaseSync, sessionId: string, seq: number): void {
  let write = navigationWriters.get(db);
  if (!write) {
    write = prepareNavigationWriter(db);
    navigationWriters.set(db, write);
  }
  write({ sessionId, seq });
}

/** Rows one chunk may rewrite. */
const BRANCH_NAVIGATION_WRITE_LIMIT = 64;
/**
 * Transcript rows one chunk may inspect. Searching for the next missing row without a bound read
 * every remaining row inside the write transaction, which on a complete store is the whole table.
 */
export const BRANCH_NAVIGATION_SCAN_WINDOW = 2048;

/**
 * Repairs missing rows in key order and returns where to continue, or null once the scan reaches
 * the end. Each call inspects at most one window and rewrites at most one batch, so a write grant
 * stays short however large the store is and whether or not anything is missing.
 */
export function backfillBranchNavigationChunk(
  db: DatabaseSync,
  cursor?: BranchNavigationCursor,
  sessionId?: string,
): BranchNavigationCursor | null {
  let query = getNodeSqliteKysely<DB>(db)
    .selectFrom("transcript_events")
    .leftJoin("transcript_branch_navigation as branch", (join) =>
      join
        .onRef("branch.session_id", "=", "transcript_events.session_id")
        .onRef("branch.seq", "=", "transcript_events.seq")
        .on(branchNavigationGenerationMatches()),
    )
    .select(["transcript_events.session_id", "transcript_events.seq", "branch.seq as saved_seq"]);
  if (sessionId !== undefined) {
    query = query.where("transcript_events.session_id", "=", sessionId);
  }
  if (cursor) {
    query = query.where((eb) =>
      eb(
        eb.refTuple("transcript_events.session_id", "transcript_events.seq"),
        ">",
        eb.tuple(cursor.sessionId, cursor.seq),
      ),
    );
  }
  const window = executeSqliteQuerySync(
    db,
    query
      .orderBy("transcript_events.session_id")
      .orderBy("transcript_events.seq")
      .limit(BRANCH_NAVIGATION_SCAN_WINDOW),
  ).rows;
  let written = 0;
  for (const row of window) {
    if (row.saved_seq !== null) {
      continue;
    }
    writeBranchNavigationRow(db, row.session_id, row.seq);
    written += 1;
    if (written === BRANCH_NAVIGATION_WRITE_LIMIT) {
      return { sessionId: row.session_id, seq: row.seq };
    }
  }
  const last = window.at(-1);
  return window.length === BRANCH_NAVIGATION_SCAN_WINDOW && last
    ? { sessionId: last.session_id, seq: last.seq }
    : null;
}
