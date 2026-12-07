import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { readSessionBranchSummaries } from "./session-accessor.sqlite-branch-summaries.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.js";
import { persistSessionTranscriptTurn } from "./session-accessor.transcript-turn.js";
import { backfillBranchNavigationChunk } from "./session-branch-navigation.js";
import {
  deleteOrphanedTranscriptIndexRowsInTransaction,
  hasOrphanedTranscriptIndexRows,
} from "./session-transcript-index.js";
import { isTranscriptReconcilePreflightClean } from "./session-transcript-reconcile-preflight.js";
import {
  reconcileSessionTranscriptIndexes,
  waitForSessionTranscriptIndexReconcilesInStateDir,
} from "./session-transcript-reconcile.js";
import { useReconcileWorkerObserver } from "./session-transcript-reconcile.test-support.js";

// Resume regression: transcript maintenance read every transcript row on each status probe and
// inside its write grant, which on a large store held the write lock for tens of seconds.
vi.mock("node:worker_threads", async () =>
  (await import("./session-transcript-reconcile.test-support.js")).createObservedWorkerThreads(),
);
const observer = useReconcileWorkerObserver();
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

// The window the navigation chunk may inspect, mirrored here so the bound is the assertion.
const SCAN_WINDOW = 2048;

function message(index: number, prefix = "message") {
  return {
    type: "message",
    id: `${prefix}-${index}`,
    parentId: index === 0 ? null : `${prefix}-${index - 1}`,
    message: { role: "user", content: `${prefix} body ${index}` },
  };
}

async function fixture(count = 1) {
  const stateDir = tempDirs.make("transcript-maintenance-");
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  const options = { agentId: "main", env };
  const scope = { ...options, sessionId: "visible", sessionKey: "agent:main:visible" };
  const sibling = { ...options, sessionId: "sibling", sessionKey: "agent:main:sibling" };
  for (const target of [scope, sibling]) {
    await persistSessionTranscriptTurn(target, {
      messages: [
        { eventId: `${target.sessionId}-seed`, message: { role: "user", content: "seed" } },
      ],
      touchSessionEntry: false,
    });
  }
  if (count > 1) {
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      ...Array.from({ length: count }, (_, index) => message(index)),
    ]);
  }
  await waitForSessionTranscriptIndexReconcilesInStateDir(stateDir);
  const database = openOpenClawAgentDatabase(options);
  return { options: { ...options, path: database.path }, scope, sibling, database, stateDir };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
});

it("inspects one bounded window per navigation chunk on a complete store", async () => {
  const { database, scope } = await fixture(SCAN_WINDOW + 40);
  const rows = database.db
    .prepare("SELECT seq FROM transcript_events ORDER BY session_id, seq")
    .all() as Array<{ seq: number }>;
  expect(database.db.prepare("SELECT count(*) n FROM transcript_branch_navigation").get()?.n).toBe(
    rows.length,
  );
  // Nothing is missing, yet the first chunk stops after one window instead of reading every row.
  const first = runSqliteImmediateTransactionSync(database.db, () =>
    backfillBranchNavigationChunk(database.db),
  );
  expect(first).not.toBeNull();
  let chunks = 1;
  let cursor = first;
  while (cursor) {
    const previous = cursor;
    cursor = runSqliteImmediateTransactionSync(database.db, () =>
      backfillBranchNavigationChunk(database.db, previous),
    );
    chunks += 1;
  }
  expect(chunks).toBe(Math.ceil(rows.length / SCAN_WINDOW));
  expect(readSessionBranchSummaries(database, scope.sessionId).branches.length).toBeGreaterThan(0);
});

it("finds orphaned index rows with index seeks, never a transcript scan", async () => {
  const { database } = await fixture();
  database.db
    .prepare("INSERT INTO session_transcript_fts_rows (session_id, message_id) VALUES (?, ?)")
    .run("gone", "gone-message");
  const statements: string[] = [];
  const prepare = database.db.prepare.bind(database.db);
  vi.spyOn(database.db, "prepare").mockImplementation((text) => {
    statements.push(text);
    return prepare(text);
  });
  expect(hasOrphanedTranscriptIndexRows(database.db)).toBe(true);
  vi.restoreAllMocks();
  const plans = statements.flatMap((text) => {
    const parameters = (text.match(/\?/g) ?? []).map(() => "");
    return (
      database.db.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...parameters) as Array<{
        detail: string;
      }>
    ).map((row) => row.detail);
  });
  expect(plans.length).toBeGreaterThan(0);
  expect(plans.filter((detail) => /^SCAN transcript_events\b/.test(detail))).toEqual([]);
  runSqliteImmediateTransactionSync(database.db, () =>
    deleteOrphanedTranscriptIndexRowsInTransaction(database.db),
  );
  expect(hasOrphanedTranscriptIndexRows(database.db)).toBe(false);
  expect(
    database.db
      .prepare("SELECT DISTINCT session_id FROM session_transcript_fts_rows ORDER BY session_id")
      .all(),
  ).toEqual([{ session_id: "sibling" }, { session_id: "visible" }]);
});

it("reports a clean index as clean without probing branch navigation", async () => {
  const { options, database } = await fixture();
  database.db.exec("DELETE FROM transcript_branch_navigation");
  expect(isTranscriptReconcilePreflightClean(options)).toBe(true);
});

it("publishes the waiting session before navigation repair, then repairs only reconciled sessions", async () => {
  const { options, database, scope, sibling } = await fixture();
  database.db.exec(
    "DELETE FROM transcript_branch_navigation; UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = 'visible'",
  );
  const order: string[] = [];
  observer.onTask = ({ observeMessage }) =>
    observeMessage((entry) => {
      if (entry.type === "plan-start" || entry.type === "navigation-backfill") {
        order.push(entry.type);
      }
    });
  await expect(reconcileSessionTranscriptIndexes(options)).resolves.toEqual({
    reconciledSessions: 1,
  });
  expect(order.indexOf("plan-start")).toBeGreaterThanOrEqual(0);
  expect(order.indexOf("plan-start")).toBeLessThan(order.indexOf("navigation-backfill"));

  // Verified once: a later pass repairs the session it reconciles and leaves the rest alone.
  const siblingSummary = readSessionBranchSummaries(database, sibling.sessionId);
  database.db
    .prepare("DELETE FROM transcript_branch_navigation WHERE session_id = ?")
    .run(sibling.sessionId);
  database.db
    .prepare("DELETE FROM transcript_branch_navigation WHERE session_id = ?")
    .run(scope.sessionId);
  database.db
    .prepare("UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = ?")
    .run(scope.sessionId);
  await expect(reconcileSessionTranscriptIndexes(options)).resolves.toEqual({
    reconciledSessions: 1,
  });
  const counts = database.db
    .prepare(
      "SELECT e.session_id, count(b.seq) saved, count(*) total FROM transcript_events e LEFT JOIN transcript_branch_navigation b ON b.session_id = e.session_id AND b.seq = e.seq GROUP BY e.session_id ORDER BY e.session_id",
    )
    .all() as Array<{ session_id: string; saved: number; total: number }>;
  const visibleRow = counts.find((row) => row.session_id === scope.sessionId)!;
  expect(visibleRow.saved).toBe(visibleRow.total);
  expect(counts.find((row) => row.session_id === sibling.sessionId)?.saved).toBe(0);
  // Reads keep their native fallback for rows the bounded pass has not reached.
  expect(readSessionBranchSummaries(database, sibling.sessionId)).toEqual(siblingSummary);
}, 30_000);
