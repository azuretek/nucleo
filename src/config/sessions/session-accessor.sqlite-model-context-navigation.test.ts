import { expect, it } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  replaceSessionEntry,
  replaceTranscriptEvents,
  waitForSessionTranscriptProjection,
} from "./session-accessor.js";
import { readSessionTranscriptModelContext } from "./session-accessor.sqlite-model-context.js";

it("does not scan discarded content arrays for compacted model-context pairing", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    const scope = {
      agentId: "main",
      sessionId: "context-navigation",
      sessionKey: "agent:main:context-navigation",
      storePath: database.path,
    };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const history = Array.from({ length: 1000 }, (_, index) => ({
      type: "message",
      id: "history-" + index,
      parentId: index ? "history-" + (index - 1) : null,
      message: { role: "user", content: "discarded-history-" + "x".repeat(700) },
    }));
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      ...history,
      {
        type: "compaction",
        id: "boundary",
        parentId: "history-999",
        firstKeptEntryId: "history-999",
        summary: "Required summary",
        tokensBefore: 10000,
      },
      {
        type: "message",
        id: "current",
        parentId: "boundary",
        message: { role: "user", content: "Current request" },
      },
    ]);
    await waitForSessionTranscriptProjection(scope);
    const reads = trackSqliteStatementExecutions(database.db, ["pairing"], (sql) =>
      sql.includes('as "navigation_json"') && sql.includes("$.message.content") ? "pairing" : null,
    );
    const plans: string[] = [];
    const prepare = database.db.prepare.bind(database.db);
    // Hook this connection only; the prototype stays untouched for every other handle.
    database.db.prepare = ((text: string) => {
      if (
        text.includes("$.message.role") &&
        text.includes('order by "active"."active_position" desc limit')
      ) {
        plans.push(text);
      }
      return prepare(text);
    }) as typeof database.db.prepare;
    try {
      const context = readSessionTranscriptModelContext(scope, undefined, {
        maxBytes: 100000,
        maxEvents: 20,
      });
      expect(context.events.map((event) => (event as { id?: unknown }).id)).toContain("current");
      expect(context.events.map((event) => (event as { id?: unknown }).id)).not.toContain(
        "history-0",
      );
      expect(reads.rowCounts.pairing).toBeLessThanOrEqual(3);
      expect(plans).toHaveLength(0);
    } finally {
      Reflect.deleteProperty(database.db, "prepare");
      reads.restore();
    }
  });
});
