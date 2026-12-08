import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.js";
import { persistSessionTranscriptTurn } from "./session-accessor.transcript-turn.js";
import {
  reconcileSessionTranscriptIndexes,
  waitForSessionTranscriptIndexReconcilesInStateDir,
} from "./session-transcript-reconcile.js";
import { useReconcileWorkerObserver } from "./session-transcript-reconcile.test-support.js";

// Restart regression: branch navigation was verified once per process, so every gateway start
// walked every transcript row in navigation windows before the port could bind.
vi.mock("node:worker_threads", async () =>
  (await import("./session-transcript-reconcile.test-support.js")).createObservedWorkerThreads(),
);
const observer = useReconcileWorkerObserver();
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

// The window one navigation chunk may inspect, mirrored so the chunk counts are the assertion.
const SCAN_WINDOW = 2048;
const ROWS = SCAN_WINDOW * 2 + 40;
// A whole-store pass inspects at least this many windows of this fixture.
const WHOLE_STORE_CHUNKS = Math.ceil(ROWS / SCAN_WINDOW);

function message(index: number, prefix = "message") {
  return {
    type: "message",
    id: `${prefix}-${index}`,
    parentId: index === 0 ? null : `${prefix}-${index - 1}`,
    message: { role: "user", content: `${prefix} body ${index}` },
  };
}

async function fixture() {
  const stateDir = tempDirs.make("navigation-restart-");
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
  await replaceTranscriptEvents(scope, [
    { type: "session", id: scope.sessionId, version: 3 },
    ...Array.from({ length: ROWS }, (_, index) => message(index)),
  ]);
  await waitForSessionTranscriptIndexReconcilesInStateDir(stateDir);
  const path = openOpenClawAgentDatabase(options).path;
  // The rows above were written in one lifecycle; the first pass of the next one checks them and
  // records how far it got, which is the steady state every later restart starts from.
  await restart(options);
  await reconcileSessionTranscriptIndexes({ ...options, path });
  return { options: { ...options, path }, scope, sibling, stateDir };
}

/** Closing every store is what a gateway restart does to this process's verification. */
async function restart(options: { agentId: string; env: NodeJS.ProcessEnv }) {
  await closeOpenClawAgentDatabasesAsync();
  return openOpenClawAgentDatabase(options);
}

function countNavigationChunks() {
  const counter = { chunks: 0 };
  observer.onTask = ({ observeMessage }) =>
    observeMessage((entry) => {
      if (entry.type === "navigation-backfill") {
        counter.chunks += 1;
      }
    });
  return counter;
}

function savedNavigation(database: ReturnType<typeof openOpenClawAgentDatabase>) {
  return database.db
    .prepare(
      "SELECT e.session_id, count(b.seq) saved, count(*) total FROM transcript_events e LEFT JOIN transcript_event_navigation b ON b.session_id = e.session_id AND b.seq = e.seq AND b.generation IS (SELECT generation FROM transcript_rewrite_watermarks w WHERE w.session_id = e.session_id) GROUP BY e.session_id ORDER BY e.session_id",
    )
    .all() as Array<{ session_id: string; saved: number; total: number }>;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
});

it("does not walk a verified store's transcript rows again on a steady-state restart", async () => {
  const { options } = await fixture();
  await restart(options);
  const counter = countNavigationChunks();
  await expect(reconcileSessionTranscriptIndexes(options)).resolves.toEqual({
    reconciledSessions: 0,
  });
  // Before the store kept its own mark this was one whole-store pass, a chunk per window.
  expect(counter.chunks).toBe(0);
}, 60_000);

it("repairs rows written after the mark without walking the whole store", async () => {
  const { options, sibling, stateDir } = await fixture();
  // A writer that keeps no navigation, such as an older binary, appends while the gateway is down.
  await persistSessionTranscriptTurn(sibling, {
    messages: [{ eventId: "late", message: { role: "user", content: "late" } }],
    touchSessionEntry: false,
  });
  await waitForSessionTranscriptIndexReconcilesInStateDir(stateDir);
  let database = await restart(options);
  database.db
    .prepare(
      "DELETE FROM transcript_event_navigation WHERE session_id = ? AND seq = (SELECT max(seq) FROM transcript_events WHERE session_id = ?)",
    )
    .run(sibling.sessionId, sibling.sessionId);
  const before = savedNavigation(database).find((row) => row.session_id === "sibling")!;
  expect(before.saved).toBe(before.total - 1);
  const counter = countNavigationChunks();
  await reconcileSessionTranscriptIndexes(options);
  expect(counter.chunks).toBeGreaterThan(0);
  expect(counter.chunks).toBeLessThan(WHOLE_STORE_CHUNKS);
  database = openOpenClawAgentDatabase(options);
  for (const row of savedNavigation(database)) {
    expect(row.saved).toBe(row.total);
  }
}, 60_000);

it("repairs a session whose generation rotated while its rows stayed", async () => {
  const { options, sibling } = await fixture();
  const database = await restart(options);
  database.db
    .prepare(
      "UPDATE transcript_rewrite_watermarks SET generation = 'rotated-elsewhere', updated_at = updated_at + 1000 WHERE session_id = ?",
    )
    .run(sibling.sessionId);
  expect(savedNavigation(database).find((row) => row.session_id === "sibling")?.saved).toBe(0);
  const counter = countNavigationChunks();
  await reconcileSessionTranscriptIndexes(options);
  expect(counter.chunks).toBeGreaterThan(0);
  expect(counter.chunks).toBeLessThan(WHOLE_STORE_CHUNKS);
  for (const row of savedNavigation(openOpenClawAgentDatabase(options))) {
    expect(row.saved).toBe(row.total);
  }
}, 60_000);

it("walks the whole store once when the mark is unusable, then records a new one", async () => {
  const { options } = await fixture();
  let database = await restart(options);
  database.db.exec("DELETE FROM cache_entries WHERE scope = 'sessions.branch-navigation'");
  database.db.exec("DELETE FROM transcript_event_navigation");
  let counter = countNavigationChunks();
  await reconcileSessionTranscriptIndexes(options);
  expect(counter.chunks).toBeGreaterThanOrEqual(WHOLE_STORE_CHUNKS);
  database = openOpenClawAgentDatabase(options);
  for (const row of savedNavigation(database)) {
    expect(row.saved).toBe(row.total);
  }
  await restart(options);
  counter = countNavigationChunks();
  await reconcileSessionTranscriptIndexes(options);
  expect(counter.chunks).toBe(0);
}, 60_000);

it("leaves navigation written while the gateway was down to a pass startup does not wait for", async () => {
  const { options, sibling, stateDir } = await fixture();
  await persistSessionTranscriptTurn(sibling, {
    messages: [{ eventId: "late", message: { role: "user", content: "late" } }],
    touchSessionEntry: false,
  });
  await waitForSessionTranscriptIndexReconcilesInStateDir(stateDir);
  const database = await restart(options);
  database.db
    .prepare(
      "DELETE FROM transcript_event_navigation WHERE session_id = ? AND seq = (SELECT max(seq) FROM transcript_events WHERE session_id = ?)",
    )
    .run(sibling.sessionId, sibling.sessionId);
  await reconcileSessionTranscriptIndexes({ ...options, deferNavigation: true });
  // Read before the deferred pass gets a turn: the awaited startup reconcile repaired nothing.
  const pending = savedNavigation(database).find((row) => row.session_id === "sibling")!;
  expect(pending.saved).toBe(pending.total - 1);
  await waitForSessionTranscriptIndexReconcilesInStateDir(stateDir);
  for (const row of savedNavigation(openOpenClawAgentDatabase(options))) {
    expect(row.saved).toBe(row.total);
  }
}, 60_000);
