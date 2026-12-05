import type { SessionTreeEntry } from "@openclaw/agent-core";
import {
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly.js";
import {
  readCurrentProjectionSnapshot,
  getActiveTranscriptKysely,
} from "./session-accessor.sqlite-projection-read.js";
import type { ResolvedTranscriptReadScope } from "./session-accessor.sqlite-scope.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import {
  transcriptEventModelNavigationSql,
  transcriptEventNavigationSql,
} from "./transcript-payload.js";

type ContextEntry = SessionTreeEntry & { seq: number };

/** A certified active projection already owns ancestry; do not rebuild discarded history. */
export function readIndexedModelContextNavigation(
  database: OpenClawAgentReadOnlyDatabase,
  resolved: ResolvedTranscriptReadScope,
  beforeRawSeq?: number,
): ContextEntry[] | undefined {
  const result = readCurrentProjectionSnapshot(database, resolved, (projection) => {
    if (projection.hasUnindexedPrefix) {
      return undefined;
    }
    const db = getActiveTranscriptKysely(database);
    const active = db
      .selectFrom("session_transcript_active_events as active")
      .innerJoin("transcript_event_identities as identity", (join) =>
        join
          .onRef("identity.session_id", "=", "active.session_id")
          .onRef("identity.seq", "=", "active.event_seq"),
      )
      .where("active.session_id", "=", resolved.sessionId)
      .$if(beforeRawSeq !== undefined, (query) =>
        query.where("active.event_seq", "<", beforeRawSeq!),
      );
    // A control after a historical fence may have changed which prefix was active.
    if (
      beforeRawSeq !== undefined &&
      executeSqliteQueryTakeFirstSync(
        database.db,
        db
          .selectFrom("transcript_event_identities")
          .select("seq")
          .where("session_id", "=", resolved.sessionId)
          .where("seq", ">=", beforeRawSeq)
          .where("event_type", "not in", [
            "message",
            "custom_message",
            "model_change",
            "thinking_level_change",
          ])
          .limit(1),
      )
    ) {
      return undefined;
    }
    const boundary = executeSqliteQueryTakeFirstSync(
      database.db,
      active
        .innerJoin("transcript_events as event", (join) =>
          join
            .onRef("event.session_id", "=", "active.session_id")
            .onRef("event.seq", "=", "active.event_seq"),
        )
        .select([
          "active.active_position",
          "identity.seq",
          transcriptEventModelNavigationSql("event").as("event_json"),
        ])
        .where("identity.event_type", "in", ["compaction", "reset"])
        .orderBy("active.active_position", "desc")
        .limit(1),
    );
    // Without a semantic boundary, the general reader still owns full pairing validation.
    if (!boundary) {
      return undefined;
    }
    const boundaryEntry = JSON.parse(boundary.event_json) as SessionTreeEntry;
    if (boundaryEntry.type !== "reset" && boundaryEntry.type !== "compaction") {
      return undefined;
    }
    let start = boundary.active_position;
    if (typeof boundaryEntry.firstKeptEntryId === "string") {
      const kept = executeSqliteQueryTakeFirstSync(
        database.db,
        active
          .innerJoin("transcript_events as event", (join) =>
            join
              .onRef("event.session_id", "=", "active.session_id")
              .onRef("event.seq", "=", "active.event_seq"),
          )
          .select([
            "active.active_position",
            transcriptEventModelNavigationSql("event").as("event_json"),
          ])
          .where("identity.event_id", "=", boundaryEntry.firstKeptEntryId),
      );
      // Opaque, duplicate, missing and forward retention anchors need the general normalizer.
      if (
        !kept ||
        !isIndexedSessionEntry(JSON.parse(kept.event_json)) ||
        kept.active_position >= start
      ) {
        return undefined;
      }
      start = kept.active_position;
    }
    const selected = new Map<number, ContextEntry>();
    const read = (query: typeof active) => {
      for (const row of iterateSqliteQuerySync(
        database.db,
        query
          .innerJoin("transcript_events as event", (join) =>
            join
              .onRef("event.session_id", "=", "active.session_id")
              .onRef("event.seq", "=", "active.event_seq"),
          )
          .select([
            "active.active_position",
            "identity.seq",
            transcriptEventModelNavigationSql("event").as("event_json"),
          ])
          .orderBy("active.active_position", "asc"),
      )) {
        selected.set(row.active_position, {
          ...(JSON.parse(row.event_json) as SessionTreeEntry),
          seq: row.seq,
        });
      }
    };
    read(active.where("active.active_position", ">=", start));
    for (const type of ["model_change", "thinking_level_change"] as const) {
      const marker = executeSqliteQueryTakeFirstSync(
        database.db,
        active
          .select("active.active_position")
          .where("active.active_position", "<", start)
          .where("identity.event_type", "=", type)
          .orderBy("active.active_position", "desc")
          .limit(1),
      );
      if (marker) {
        read(active.where("active.active_position", "=", marker.active_position));
      }
    }
    // The latest assistant can supersede an earlier explicit model marker.
    // Preserve descending projection order before inspecting role; SQL may otherwise sort
    // every historical message and visit its payload pages before applying LIMIT.
    const candidates = active
      .innerJoin("transcript_events as event", (join) =>
        join
          .onRef("event.session_id", "=", "active.session_id")
          .onRef("event.seq", "=", "active.event_seq"),
      )
      .select(["active.active_position", transcriptEventNavigationSql("event").as("event_json")])
      .where("active.active_position", "<", start)
      .where("identity.event_type", "=", "message")
      .orderBy("active.active_position", "desc");
    for (const candidate of iterateSqliteQuerySync(database.db, candidates)) {
      if (JSON.parse(candidate.event_json).message?.role === "assistant") {
        read(active.where("active.active_position", "=", candidate.active_position));
        break;
      }
    }
    return [...selected.entries()]
      .toSorted(([left], [right]) => left - right)
      .map(([, entry]) => entry);
  });
  return result.kind === "value" ? result.value : undefined;
}
