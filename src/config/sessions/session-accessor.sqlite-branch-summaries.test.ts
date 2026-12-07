import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import * as sqliteRuntime from "../../infra/node-sqlite.js";
import { assertSqliteSchemaContains } from "../../infra/sqlite-schema-contract.js";
import { extractSqliteTableSchema } from "../../infra/sqlite-schema-sql.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { withFreshOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly-open.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "../../state/openclaw-agent-schema.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import {
  appendTranscriptMessage,
  listSessionBranches,
  loadSessionEntry,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import { readSessionBranchSummaries } from "./session-accessor.sqlite-branch-summaries.js";
import { readSessionBranchSummariesInWorker } from "./session-accessor.sqlite-branches.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import { replaceTranscriptEventsSync } from "./session-accessor.sqlite-transcript-write.js";
import type { SessionBranchListResult } from "./session-accessor.types.js";
import {
  backfillBranchNavigationChunk,
  hasPendingBranchNavigation,
} from "./session-branch-navigation.js";
import { prepareTranscriptPayload } from "./transcript-payload.js";

const tempDirs = createTempDirTracker();

afterEach(async () => {
  vi.restoreAllMocks();
  for (const stateDir of tempDirs.dirs) {
    await cleanupSessionStateForTest({ stateDir });
  }
  tempDirs.cleanup();
});

function message(
  id: string,
  parentId: string | null,
  content: unknown,
  options: { role?: string; phase?: string; appendMode?: string; timestamp?: string } = {},
): Record<string, unknown> {
  const { role = "user", phase, ...eventFields } = options;
  return {
    type: "message",
    id,
    parentId,
    message: { role, content, ...(phase ? { phase } : {}) },
    ...eventFields,
  };
}

const cases: Array<{
  name: string;
  events: Record<string, unknown>[];
  expected: Extract<SessionBranchListResult, { status: "ok" }>;
}> = [
  {
    name: "validates a cycle before accepting its leaf's nonempty text",
    events: [
      message("root", null, "root"),
      { type: "extension", id: "cycle-parent", parentId: "cycle-message" },
      message("cycle-message", "cycle-parent", "must not bypass the cycle", {
        role: "assistant",
        appendMode: "side",
      }),
      { type: "leaf", id: "selected", parentId: "root", targetId: "cycle-message" },
    ],
    expected: {
      status: "ok",
      branches: [
        { leafEntryId: "cycle-message", headline: "", messageCount: 0, active: true },
        { leafEntryId: "root", headline: "root", messageCount: 1, active: false },
      ],
    },
  },
  {
    name: "duplicate tip occurrences use the final record without reordering",
    events: [
      message("root", null, "root"),
      message("duplicate", "root", "old", { appendMode: "side", timestamp: "old time" }),
      message("middle", "root", "middle", { appendMode: "side" }),
      message("duplicate", "root", "new", { appendMode: "side", timestamp: "  new time  " }),
    ],
    expected: {
      status: "ok",
      branches: [
        { leafEntryId: "root", headline: "root", messageCount: 1, active: true },
        {
          leafEntryId: "duplicate",
          headline: "new",
          messageCount: 2,
          updatedAt: "  new time  ",
          active: false,
        },
        { leafEntryId: "middle", headline: "middle", messageCount: 2, active: false },
        {
          leafEntryId: "duplicate",
          headline: "new",
          messageCount: 2,
          updatedAt: "  new time  ",
          active: false,
        },
      ],
    },
  },
  {
    name: "duplicate IDs can change from message to leaf control",
    events: [
      message("root", null, "root"),
      message("duplicate", "root", "discarded payload", { appendMode: "side" }),
      {
        type: "leaf",
        id: "duplicate",
        parentId: "root",
        targetId: "root",
        timestamp: "  marker time  ",
      },
      message("tail", "duplicate", "tail"),
    ],
    expected: {
      status: "ok",
      branches: [
        { leafEntryId: "tail", headline: "tail", messageCount: 2, active: true },
        {
          leafEntryId: "duplicate",
          headline: "root",
          messageCount: 1,
          updatedAt: "  marker time  ",
          active: false,
        },
      ],
    },
  },
  {
    name: "forward opaque parents and cycles keep existing summary behavior",
    events: [
      message("root", null, "root"),
      { type: "extension", id: "forward", parentId: "later", payload: "opaque" },
      { type: "extension", id: "later", parentId: "root" },
      { type: "extension", id: "cycle-a", parentId: "cycle-b" },
      { type: "extension", id: "cycle-b", parentId: "cycle-a" },
      { type: "leaf", id: "selected", parentId: "root", targetId: "cycle-a" },
    ],
    expected: {
      status: "ok",
      branches: [
        { leafEntryId: "cycle-a", headline: "", messageCount: 0, active: true },
        { leafEntryId: "forward", headline: "root", messageCount: 1, active: false },
      ],
    },
  },
  {
    name: "parentless rows and invalid controls retain reset navigation",
    events: [
      message("root", null, "root"),
      {
        type: "message",
        id: "parentless",
        message: { role: "assistant", content: "continuation" },
      },
      message("invalid", "", "must stay hidden"),
      { type: "extension", id: "opaque", parentId: "parentless", payload: "opaque" },
      {
        type: "leaf",
        id: "selected",
        parentId: "opaque",
        targetId: "parentless",
        appendParentId: "opaque",
      },
      message("next", "opaque", "next"),
      {
        type: "leaf",
        id: "invalid-control",
        parentId: "next",
        targetId: "root",
        appendParentId: "missing",
      },
      message("child", "invalid-control", "child"),
      { type: "reset", id: "reset", parentId: "child" },
      { type: "leaf", id: "old-control", parentId: "reset", targetId: "root" },
      message("fresh", null, "fresh"),
    ],
    expected: {
      status: "ok",
      branches: [
        { leafEntryId: "fresh", headline: "fresh", messageCount: 5, active: true },
        { leafEntryId: "opaque", headline: "continuation", messageCount: 2, active: false },
      ],
    },
  },
  {
    name: "headlines count messages and preserve phase and timestamp rules",
    events: [
      message("root", null, [
        { type: "text", text: "user " },
        { type: "text", text: "joined" },
      ]),
      message("analysis", "root", "not the headline", { role: "assistant", phase: "commentary" }),
      message("answer", "analysis", " final\n  answer ", {
        role: "assistant",
        phase: "final_answer",
      }),
      message("tool", "answer", { unrelated: "tool result" }, { role: "toolResult" }),
      { type: "message", id: "malformed", parentId: "tool", message: null },
      {
        type: "custom_message",
        id: "custom",
        parentId: "malformed",
        content: "not a message",
        timestamp: "  exact timestamp  ",
      },
    ],
    expected: {
      status: "ok",
      branches: [
        {
          leafEntryId: "custom",
          headline: "final answer",
          messageCount: 5,
          updatedAt: "  exact timestamp  ",
          active: true,
        },
      ],
    },
  },
  {
    name: "headlines retain 120 code points and truncate only longer values",
    events: [
      message("root", null, "root"),
      message("exact", "root", "🦞".repeat(120), { appendMode: "side" }),
      message("long", "root", "🦞".repeat(121), { appendMode: "side" }),
      message(
        "joined",
        "root",
        [
          { type: "text", text: "café" },
          { type: "text", text: "🦞" },
        ],
        { appendMode: "side" },
      ),
    ],
    expected: {
      status: "ok",
      branches: [
        { leafEntryId: "root", headline: "root", messageCount: 1, active: true },
        { leafEntryId: "joined", headline: "café🦞", messageCount: 2, active: false },
        { leafEntryId: "long", headline: `${"🦞".repeat(119)}…`, messageCount: 2, active: false },
        { leafEntryId: "exact", headline: "🦞".repeat(120), messageCount: 2, active: false },
      ],
    },
  },
];

async function seedStoredBranchEvents(events: Record<string, unknown>[]) {
  const agentId = "main";
  const env = { ...process.env, OPENCLAW_STATE_DIR: tempDirs.make("openclaw-branch-summary-") };
  const scope = {
    agentId,
    env,
    sessionId: "branch-summary",
    sessionKey: "agent:main:branch-summary",
  };
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  expect(
    replaceTranscriptEventsSync(scope, [{ type: "session", id: scope.sessionId, version: 3 }]),
  ).toBe(true);
  if (events.length === 0) {
    return scope;
  }
  // Seed stored rows directly so append-time deduplication cannot erase reader compatibility cases.
  runOpenClawAgentWriteTransaction(
    (database) => {
      executeSqliteQuerySync(
        database.db,
        getSessionKysely(database.db)
          .insertInto("transcript_events")
          .values(
            events.map((event, index) => ({
              session_id: scope.sessionId,
              seq: index + 2,
              event_json: JSON.stringify(event),
              created_at: 1,
            })),
          ),
      );
    },
    { agentId, env },
  );
  return scope;
}

describe("stored branch summary compatibility", () => {
  it.each(cases)("$name", async ({ events, expected }) => {
    const scope = await seedStoredBranchEvents(events);

    await expect(listSessionBranches(scope)).resolves.toEqual(expected);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, env: scope.env });
    runSqliteImmediateTransactionSync(database.db, () => {
      backfillBranchNavigationChunk(database.db);
    });
    expect(readSessionBranchSummaries(database, scope.sessionId).branches).toEqual(
      expected.branches,
    );
    expect((await loadTranscriptEvents(scope)).slice(1)).toEqual(events);
  });
});

it("extends a selected ancestor while retaining its inactive descendants and headline", async () => {
  const events = [
    message("root", null, "root headline", { timestamp: "old time" }),
    message("side", "root", "side headline", { appendMode: "side" }),
    { type: "leaf", id: "selected", parentId: "side", targetId: "root" },
  ];
  const scope = await seedStoredBranchEvents([]);
  replaceTranscriptEventsSync(scope, [
    { type: "session", id: scope.sessionId, version: 3 },
    ...events,
  ]);
  await expect(listSessionBranches(scope)).resolves.toMatchObject({
    status: "ok",
    branches: [
      { leafEntryId: "root", active: true },
      { leafEntryId: "side", active: false },
    ],
  });
  await appendTranscriptMessage(scope, {
    eventId: "tool",
    parentId: "root",
    now: 2_000,
    message: { role: "toolResult", content: "tool result" },
  });
  await appendTranscriptMessage(scope, {
    eventId: "analysis",
    parentId: "tool",
    now: 3_000,
    message: { role: "assistant", content: "hidden", phase: "commentary" },
  });
  await expect(listSessionBranches(scope)).resolves.toEqual({
    status: "ok",
    branches: [
      {
        leafEntryId: "analysis",
        headline: "root headline",
        messageCount: 3,
        active: true,
        updatedAt: "1970-01-01T00:00:03.000Z",
      },
      { leafEntryId: "side", headline: "side headline", messageCount: 2, active: false },
    ],
  });
});

it("rescans when an append resolves an older opaque forward reference", async () => {
  const scope = await seedStoredBranchEvents([]);
  replaceTranscriptEventsSync(scope, [
    { type: "session", id: scope.sessionId, version: 3 },
    message("root", null, "root headline"),
    { type: "extension", id: "forward", parentId: "future" },
  ]);
  await expect(listSessionBranches(scope)).resolves.toMatchObject({
    status: "ok",
    branches: [
      { leafEntryId: "root", messageCount: 1, active: true },
      { leafEntryId: "forward", messageCount: 0, active: false },
    ],
  });
  await appendTranscriptMessage(scope, {
    eventId: "future",
    parentId: "root",
    now: 1_000,
    message: { role: "user", content: "new headline" },
  });
  await expect(listSessionBranches(scope)).resolves.toEqual({
    status: "ok",
    branches: [
      {
        leafEntryId: "future",
        headline: "new headline",
        messageCount: 2,
        active: true,
        updatedAt: "1970-01-01T00:00:01.000Z",
      },
      { leafEntryId: "forward", headline: "new headline", messageCount: 2, active: false },
    ],
  });
});

it("rejects a malformed unused row before choosing an available headline", async () => {
  const scope = await seedStoredBranchEvents([message("root", null, "available headline")]);
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId, env: scope.env });
  executeSqliteQuerySync(
    database.db,
    getSessionKysely(database.db).insertInto("transcript_events").values({
      session_id: scope.sessionId,
      seq: 3,
      event_json: "{invalid",
      created_at: 1,
    }),
  );
  runSqliteImmediateTransactionSync(database.db, () => {
    backfillBranchNavigationChunk(database.db);
  });
  expect(
    database.db
      .prepare("SELECT navigation_json FROM transcript_event_navigation WHERE seq = 3")
      .get()?.navigation_json,
  ).toBe("{invalid");
  await expect(listSessionBranches(scope)).resolves.toEqual({ status: "failed" });
  expect(database.db.isTransaction).toBe(false);
});

it("uses one snapshot for navigation and lazy headline reads", async () => {
  const scope = await seedStoredBranchEvents([
    message("root", null, "original headline"),
    message("tail", "root", "tool payload", { role: "toolResult" }),
  ]);
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId, env: scope.env });
  const writer = new DatabaseSync(database.path);
  const databaseIdentity = readOpenClawAgentDatabaseIdentity(database).identity;
  if (typeof databaseIdentity !== "string") {
    throw new Error("expected a persisted branch fixture");
  }
  const request = {
    database: { agentId: scope.agentId, path: database.path },
    databaseIdentity,
    sessionKey: scope.sessionKey,
    sessionId: scope.sessionId,
    lifecycleRevision: loadSessionEntry(scope)?.lifecycleRevision,
  };
  const openSqlite = sqliteRuntime.openNodeSqliteDatabase;
  let changed = false;
  const spy = vi
    .spyOn(sqliteRuntime, "openNodeSqliteDatabase")
    .mockImplementation((pathname, options) => {
      const connection = openSqlite(pathname, options);
      if (pathname === database.path && options?.readOnly) {
        const prepare = connection.prepare.bind(connection);
        vi.spyOn(connection, "prepare").mockImplementation((sqlText) => {
          if (
            !changed &&
            sqlText.includes('from "transcript_events"') &&
            sqlText.includes('as "event_json"') &&
            sqlText.includes('"seq" = ?')
          ) {
            changed = true;
            expect(connection.isTransaction).toBe(true);
            runSqliteImmediateTransactionSync(writer, () => {
              executeSqliteQuerySync(
                writer,
                getSessionKysely(writer)
                  .updateTable("transcript_events")
                  .set(
                    prepareTranscriptPayload(
                      writer,
                      JSON.stringify(message("root", null, "replacement headline")),
                    ),
                  )
                  .where("session_id", "=", scope.sessionId)
                  .where("seq", "=", 2),
              );
              executeSqliteQuerySync(
                writer,
                getSessionKysely(writer)
                  .updateTable("transcript_rewrite_watermarks")
                  .set({ generation: "external-rewrite" })
                  .where("session_id", "=", scope.sessionId),
              );
            });
          }
          return prepare(sqlText);
        });
      }
      return connection;
    });
  try {
    expect(readSessionBranchSummariesInWorker(request)).toMatchObject({
      status: "ok",
      branches: [{ headline: "original headline", messageCount: 2 }],
    });
    expect(changed).toBe(true);
  } finally {
    spy.mockRestore();
    writer.close();
  }
  expect(readSessionBranchSummariesInWorker(request)).toMatchObject({
    status: "ok",
    branches: [{ headline: "replacement headline", messageCount: 2 }],
  });
});

it("does not hydrate historical identity bodies to build branch navigation", async () => {
  const scope = await seedStoredBranchEvents(
    Array.from({ length: 1000 }, (_, index) =>
      message(
        "bounded-" + index,
        index ? "bounded-" + (index - 1) : null,
        "historical-body-" + "x".repeat(700),
      ),
    ),
  );
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId, env: scope.env });
  const reads = trackSqliteStatementExecutions(database.db, ["navigation", "headline"], (sql) =>
    sql.includes('as "identity_id"')
      ? "navigation"
      : sql.includes('as "event_json"')
        ? "headline"
        : null,
  );
  try {
    const result = readSessionBranchSummaries(database, scope.sessionId);
    expect(result.branches).toHaveLength(1);
    expect(result.branches[0]?.messageCount).toBe(1000);
    expect(result.branches[0]?.headline).toContain("historical-body-");
    expect(reads.rowCounts.navigation).toBe(1001);
    expect(reads.textBytes.navigation).toBeLessThan(300_000);
    expect(reads.rowCounts.headline).toBe(1);
  } finally {
    reads.restore();
  }
});

it("reads saved navigation without evaluating historical message JSON", async () => {
  const scope = await seedStoredBranchEvents([]);
  await appendTranscriptMessage(scope, {
    eventId: "saved",
    now: 2_000,
    message: { role: "user", content: "saved headline" },
  });
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId, env: scope.env });
  database.db.function("json_remove", { varargs: true }, () => {
    throw new Error("historical body was scanned");
  });
  expect(readSessionBranchSummaries(database, scope.sessionId).branches[0]).toMatchObject({
    headline: "saved headline",
    messageCount: 1,
    active: true,
  });
});

it("backfills legacy navigation in bounded transactions without changing canonical rows", async () => {
  const scope = await seedStoredBranchEvents(
    Array.from({ length: 130 }, (_, i) =>
      message("legacy-" + i, i ? "legacy-" + (i - 1) : null, "legacy body " + i),
    ),
  );
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId, env: scope.env });
  const canonical = database.db.prepare("SELECT * FROM transcript_events ORDER BY seq").all();
  const before = readSessionBranchSummaries(database, scope.sessionId);
  database.db.exec("DELETE FROM transcript_event_navigation");
  expect(hasPendingBranchNavigation(database.db)).toBe(true);
  expect(readSessionBranchSummaries(database, scope.sessionId)).toEqual(before);
  runSqliteImmediateTransactionSync(database.db, () => {
    expect(backfillBranchNavigationChunk(database.db)).not.toBeNull();
  });
  expect(database.db.prepare("SELECT count(*) n FROM transcript_event_navigation").get()?.n).toBe(
    64,
  );
  runSqliteImmediateTransactionSync(database.db, () => {
    backfillBranchNavigationChunk(database.db);
  });
  runSqliteImmediateTransactionSync(database.db, () => {
    expect(backfillBranchNavigationChunk(database.db)).toBeNull();
  });
  expect(hasPendingBranchNavigation(database.db)).toBe(false);
  expect(database.db.prepare("SELECT * FROM transcript_events ORDER BY seq").all()).toEqual(
    canonical,
  );
  expect(readSessionBranchSummaries(database, scope.sessionId)).toEqual(before);
});

it("admits old same-version rows without an opening rewrite and rebuilds after reopen", async () => {
  const scope = await seedStoredBranchEvents([message("reopen", null, "reopened headline")]);
  const options = { agentId: scope.agentId, env: scope.env };
  const database = openOpenClawAgentDatabase(options);
  const before = readSessionBranchSummaries(database, scope.sessionId);
  const version = database.db.prepare("PRAGMA user_version").get();
  const priorSchema = OPENCLAW_AGENT_SCHEMA_SQL.replace(
    extractSqliteTableSchema(OPENCLAW_AGENT_SCHEMA_SQL, "transcript_event_navigation"),
    "",
  );
  expect(() =>
    assertSqliteSchemaContains(database.db, "previous same-version reader", priorSchema),
  ).not.toThrow();
  database.db.exec("DROP TABLE transcript_event_navigation");
  await closeOpenClawAgentDatabasesAsync();
  const reopened = openOpenClawAgentDatabase(options);
  expect(reopened.db.prepare("PRAGMA user_version").get()).toEqual(version);
  expect(reopened.db.prepare("SELECT count(*) n FROM transcript_event_navigation").get()?.n).toBe(
    0,
  );
  expect(readSessionBranchSummaries(reopened, scope.sessionId)).toEqual(before);
  runSqliteImmediateTransactionSync(reopened.db, () => {
    backfillBranchNavigationChunk(reopened.db);
  });
  expect(readSessionBranchSummaries(reopened, scope.sessionId)).toEqual(before);
  await closeOpenClawAgentDatabasesAsync();
  expect(readSessionBranchSummaries(openOpenClawAgentDatabase(options), scope.sessionId)).toEqual(
    before,
  );
});

it("rejects saved navigation from an older writer's rewritten generation", async () => {
  const scope = await seedStoredBranchEvents([message("old-generation", null, "old headline")]);
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId, env: scope.env });
  runSqliteImmediateTransactionSync(database.db, () => {
    backfillBranchNavigationChunk(database.db);
  });
  expect(hasPendingBranchNavigation(database.db)).toBe(false);
  database.db
    .prepare(
      "UPDATE transcript_events SET event_json = ?, event_zstd = NULL, navigation_json = NULL WHERE session_id = ? AND seq = 2",
    )
    .run(JSON.stringify(message("replacement", null, "new headline")), scope.sessionId);
  database.db
    .prepare("UPDATE transcript_rewrite_watermarks SET generation = ? WHERE session_id = ?")
    .run("older-writer-rewrite", scope.sessionId);
  expect(hasPendingBranchNavigation(database.db)).toBe(true);
  expect(readSessionBranchSummaries(database, scope.sessionId).branches[0]).toMatchObject({
    leafEntryId: "replacement",
    headline: "new headline",
  });
  runSqliteImmediateTransactionSync(database.db, () => {
    backfillBranchNavigationChunk(database.db);
  });
  expect(hasPendingBranchNavigation(database.db)).toBe(false);
  expect(readSessionBranchSummaries(database, scope.sessionId).branches[0]).toMatchObject({
    leafEntryId: "replacement",
    headline: "new headline",
  });
});

it("reads a previous same-version database read-only first without creating navigation storage", async () => {
  const scope = await seedStoredBranchEvents([message("readonly", null, "native headline")]);
  const options = { agentId: scope.agentId, env: scope.env };
  const database = openOpenClawAgentDatabase(options);
  const before = readSessionBranchSummaries(database, scope.sessionId);
  const request = {
    database: { agentId: scope.agentId, path: database.path },
    databaseIdentity: readOpenClawAgentDatabaseIdentity(database).identity as string,
    sessionKey: scope.sessionKey,
    sessionId: scope.sessionId,
    lifecycleRevision: loadSessionEntry(scope)?.lifecycleRevision,
  };
  database.db.exec("DROP TABLE transcript_event_navigation");
  await closeOpenClawAgentDatabasesAsync();
  expect(
    withFreshOpenClawAgentDatabaseReadOnly((readonly) => {
      const statements: string[] = [];
      const prepare = readonly.db.prepare.bind(readonly.db);
      vi.spyOn(readonly.db, "prepare").mockImplementation((text) => {
        statements.push(text);
        return prepare(text);
      });
      expect(readSessionBranchSummaries(readonly, scope.sessionId)).toEqual(before);
      expect(
        statements.filter((text) =>
          /sqlite_schema|table_info|schema_version|user_version/i.test(text),
        ),
      ).toEqual([]);
      expect(() => readonly.db.exec("CREATE TABLE forbidden_write (id INTEGER)")).toThrow();
      return readonly.db
        .prepare("SELECT name FROM sqlite_schema WHERE name = 'transcript_event_navigation'")
        .get();
    }, options),
  ).toEqual({ found: true, value: undefined });
  expect(readSessionBranchSummariesInWorker(request)).toMatchObject({
    status: "ok",
    branches: before.branches,
  });
});

it("revisits an older-writer rewrite behind the backfill cursor on the next admission pass", async () => {
  const scope = await seedStoredBranchEvents(
    Array.from({ length: 130 }, (_, i) =>
      message("interleaved-" + i, i ? "interleaved-" + (i - 1) : null, "body " + i),
    ),
  );
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId, env: scope.env });
  database.db.exec("DELETE FROM transcript_event_navigation");
  let cursor = runSqliteImmediateTransactionSync(database.db, () =>
    backfillBranchNavigationChunk(database.db),
  );
  expect(cursor?.seq).toBe(64);
  database.db
    .prepare(
      "UPDATE transcript_events SET event_json = ?, navigation_json = NULL WHERE session_id = ? AND seq = 2",
    )
    .run(JSON.stringify(message("rewritten-root", null, "rewritten root")), scope.sessionId);
  database.db
    .prepare("UPDATE transcript_rewrite_watermarks SET generation = ? WHERE session_id = ?")
    .run("interleaved-rewrite", scope.sessionId);
  const expected = readSessionBranchSummaries(database, scope.sessionId);
  while (cursor) {
    const previous = cursor;
    cursor = runSqliteImmediateTransactionSync(database.db, () =>
      backfillBranchNavigationChunk(database.db, previous),
    );
  }
  expect(hasPendingBranchNavigation(database.db)).toBe(true);
  expect(readSessionBranchSummaries(database, scope.sessionId)).toEqual(expected);
  runSqliteImmediateTransactionSync(database.db, () => backfillBranchNavigationChunk(database.db));
  expect(hasPendingBranchNavigation(database.db)).toBe(false);
  expect(readSessionBranchSummaries(database, scope.sessionId)).toEqual(expected);
});

it("keeps saved navigation with a transcript row that moves to another sequence", async () => {
  const scope = await seedStoredBranchEvents([message("root", null, "root headline")]);
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId, env: scope.env });
  runSqliteImmediateTransactionSync(database.db, () => {
    backfillBranchNavigationChunk(database.db);
  });
  expect(hasPendingBranchNavigation(database.db)).toBe(false);
  const before = readSessionBranchSummaries(database, scope.sessionId);
  const header = database.db
    .prepare(
      "SELECT seq FROM transcript_event_identities WHERE session_id = ? AND event_type = 'session'",
    )
    .get(scope.sessionId)?.seq;
  expect(typeof header).toBe("number");
  // Upstream stores may keep a header away from its first sequence; moving one is a valid write.
  runSqliteImmediateTransactionSync(database.db, () => {
    database.db.exec("PRAGMA defer_foreign_keys = ON");
    for (const table of ["transcript_event_identities", "transcript_events"]) {
      database.db
        .prepare(`UPDATE ${table} SET seq = -7 WHERE session_id = ? AND seq = ?`)
        .run(scope.sessionId, header as number);
    }
  });
  expect(hasPendingBranchNavigation(database.db)).toBe(false);
  expect(readSessionBranchSummaries(database, scope.sessionId)).toEqual(before);
});

it("moves saved navigation out of the first navigation table when an older store opens", async () => {
  const scope = await seedStoredBranchEvents([message("kept", null, "kept headline")]);
  const options = { agentId: scope.agentId, env: scope.env };
  const database = openOpenClawAgentDatabase(options);
  runSqliteImmediateTransactionSync(database.db, () => {
    backfillBranchNavigationChunk(database.db);
  });
  const saved = database.db.prepare("SELECT * FROM transcript_event_navigation ORDER BY seq").all();
  expect(saved.length).toBeGreaterThan(1);
  const before = readSessionBranchSummaries(database, scope.sessionId);
  // The first release's table: the same rows under a key that followed deletion only.
  const firstTable = extractSqliteTableSchema(
    OPENCLAW_AGENT_SCHEMA_SQL,
    "transcript_event_navigation",
  )
    .replace("transcript_event_navigation", "transcript_branch_navigation")
    .replace(" ON UPDATE CASCADE", "");
  expect(firstTable).not.toContain("ON UPDATE");
  database.db.exec(`${firstTable}
    INSERT INTO transcript_branch_navigation SELECT * FROM transcript_event_navigation;
    DROP TABLE transcript_event_navigation;`);
  await closeOpenClawAgentDatabasesAsync();
  const reopened = openOpenClawAgentDatabase(options);
  expect(
    reopened.db
      .prepare("SELECT name FROM sqlite_schema WHERE name = 'transcript_branch_navigation'")
      .get(),
  ).toBeUndefined();
  expect(
    reopened.db.prepare("SELECT * FROM transcript_event_navigation ORDER BY seq").all(),
  ).toEqual(saved);
  expect(readSessionBranchSummaries(reopened, scope.sessionId)).toEqual(before);
});
