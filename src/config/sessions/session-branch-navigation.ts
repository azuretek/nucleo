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
    .leftJoin("transcript_event_navigation as branch", (join) =>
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
      .insertInto("transcript_event_navigation")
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
    .leftJoin("transcript_event_navigation as branch", (join) =>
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

/**
 * How far a completed navigation pass verified this store, kept in the store itself so a copy
 * carries it and a restart can resume from it. Bump the version when saved navigation changes
 * shape, so an older verification stops counting.
 */
export type BranchNavigationMark = {
  version: number;
  /** The newest transcript row when the pass started, by rowid. */
  maxRowid: number;
  sessionId: string;
  seq: number;
  /** The newest rewrite-generation rotation when the pass started. */
  rewrittenAt: number;
};

/**
 * What a navigation pass must still check: nothing, the rows written after a recorded mark plus
 * the sessions whose generation rotated since, or the whole store. `mark` is the high-water to
 * record once that work completes.
 */
export type BranchNavigationScope =
  | { kind: "verified" }
  | { kind: "since"; afterRowid: number; sessionIds: string[]; mark: BranchNavigationMark }
  | { kind: "full"; mark?: BranchNavigationMark };

const BRANCH_NAVIGATION_MARK_VERSION = 1;
const BRANCH_NAVIGATION_MARK_SCOPE = "sessions.branch-navigation";
const BRANCH_NAVIGATION_MARK_KEY = "verified-through";

function transcriptRowid(): RawBuilder<number> {
  return /* kysely-allow-raw: SQLite's implicit rowid of the fixed transcript table. */ sql<number>`transcript_events.rowid`;
}

function readBranchNavigationHighWater(db: DatabaseSync): BranchNavigationMark | undefined {
  const query = getNodeSqliteKysely<DB>(db);
  const newest = executeSqliteQueryTakeFirstSync(
    db,
    query
      .selectFrom("transcript_events")
      .select([transcriptRowid().as("row_id"), "session_id", "seq"])
      .orderBy(transcriptRowid(), "desc")
      .limit(1),
  );
  if (!newest) {
    return undefined;
  }
  const rotated = executeSqliteQueryTakeFirstSync(
    db,
    query
      .selectFrom("transcript_rewrite_watermarks")
      .select((eb) => eb.fn.max("updated_at").as("rewritten_at")),
  );
  return {
    version: BRANCH_NAVIGATION_MARK_VERSION,
    maxRowid: newest.row_id,
    sessionId: newest.session_id,
    seq: newest.seq,
    rewrittenAt: Number(rotated?.rewritten_at ?? 0),
  };
}

function readRecordedBranchNavigationMark(db: DatabaseSync): BranchNavigationMark | undefined {
  const row = executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<DB>(db)
      .selectFrom("cache_entries")
      .select("value_json")
      .where("scope", "=", BRANCH_NAVIGATION_MARK_SCOPE)
      .where("key", "=", BRANCH_NAVIGATION_MARK_KEY),
  );
  if (!row?.value_json) {
    return undefined;
  }
  try {
    const mark = JSON.parse(row.value_json) as Partial<BranchNavigationMark>;
    return mark.version === BRANCH_NAVIGATION_MARK_VERSION &&
      Number.isSafeInteger(mark.maxRowid) &&
      typeof mark.sessionId === "string" &&
      Number.isSafeInteger(mark.seq) &&
      Number.isFinite(mark.rewrittenAt)
      ? (mark as BranchNavigationMark)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Rows above a recorded mark are exactly the rows written after the pass that recorded it, as
 * long as the marked row is still in place: SQLite gives a new row a rowid above the current
 * maximum, so nothing lands below the mark while the marked row survives. The marked row must
 * also still have its saved navigation, so a rebuilt companion table counts as unverified. A
 * missing, moved or renumbered mark, or a different mark version, means the whole store.
 */
export function readBranchNavigationScope(db: DatabaseSync): BranchNavigationScope {
  const highWater = readBranchNavigationHighWater(db);
  if (!highWater) {
    // An empty store has nothing to verify; record nothing so its first rows start a full pass.
    return { kind: "full" };
  }
  const recorded = readRecordedBranchNavigationMark(db);
  if (!recorded) {
    return { kind: "full", mark: highWater };
  }
  const query = getNodeSqliteKysely<DB>(db);
  const marked = executeSqliteQueryTakeFirstSync(
    db,
    query
      .selectFrom("transcript_events")
      .leftJoin("transcript_event_navigation as branch", (join) =>
        join
          .onRef("branch.session_id", "=", "transcript_events.session_id")
          .onRef("branch.seq", "=", "transcript_events.seq")
          .on(branchNavigationGenerationMatches()),
      )
      .select(["transcript_events.session_id", "transcript_events.seq", "branch.seq as saved_seq"])
      .where(transcriptRowid(), "=", recorded.maxRowid),
  );
  if (
    marked?.session_id !== recorded.sessionId ||
    marked.seq !== recorded.seq ||
    marked.saved_seq === null
  ) {
    return { kind: "full", mark: highWater };
  }
  if (highWater.maxRowid === recorded.maxRowid && highWater.rewrittenAt <= recorded.rewrittenAt) {
    return { kind: "verified" };
  }
  // A rotation keeps a session's rows but fences their saved navigation by generation.
  const rotated = executeSqliteQuerySync(
    db,
    query
      .selectFrom("transcript_rewrite_watermarks")
      .select("session_id")
      .where("updated_at", ">", recorded.rewrittenAt)
      .orderBy("session_id"),
  ).rows.map((row) => row.session_id);
  return { kind: "since", afterRowid: recorded.maxRowid, sessionIds: rotated, mark: highWater };
}

/** Records a completed pass; called only inside a projection write transaction. */
export function recordBranchNavigationVerified(db: DatabaseSync, mark: BranchNavigationMark): void {
  const value = JSON.stringify(mark);
  const updatedAt = Date.now();
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<DB>(db)
      .insertInto("cache_entries")
      .values({
        scope: BRANCH_NAVIGATION_MARK_SCOPE,
        key: BRANCH_NAVIGATION_MARK_KEY,
        value_json: value,
        blob: null,
        expires_at: null,
        updated_at: updatedAt,
      })
      .onConflict((conflict) =>
        conflict.columns(["scope", "key"]).doUpdateSet({
          value_json: value,
          blob: null,
          expires_at: null,
          updated_at: updatedAt,
        }),
      ),
  );
}

/**
 * Repairs missing rows among those written after `afterRowid`, in rowid order, and returns the
 * rowid to continue after, or null once the scan reaches the end. Like the keyset chunk, each call
 * inspects at most one window and rewrites at most one batch.
 */
export function backfillBranchNavigationSinceChunk(
  db: DatabaseSync,
  afterRowid: number,
): number | null {
  const window = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<DB>(db)
      .selectFrom("transcript_events")
      .leftJoin("transcript_event_navigation as branch", (join) =>
        join
          .onRef("branch.session_id", "=", "transcript_events.session_id")
          .onRef("branch.seq", "=", "transcript_events.seq")
          .on(branchNavigationGenerationMatches()),
      )
      .select([
        transcriptRowid().as("row_id"),
        "transcript_events.session_id",
        "transcript_events.seq",
        "branch.seq as saved_seq",
      ])
      .where(transcriptRowid(), ">", afterRowid)
      .orderBy(transcriptRowid())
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
      return row.row_id;
    }
  }
  const last = window.at(-1);
  return window.length === BRANCH_NAVIGATION_SCAN_WINDOW && last ? last.row_id : null;
}
