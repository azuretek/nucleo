import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INBOUND_CONTEXT_MARKER } from "../auto-reply/reply/inbound-context-marker.js";
import type { TranscriptEvent } from "../config/sessions/session-accessor.js";
import {
  replaceTranscriptEventsSync,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { readTranscriptSnapshot } from "../config/sessions/session-accessor.sqlite-read.js";
import { appendTranscriptEventsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { waitForSessionTranscriptIndexReconcile } from "../config/sessions/session-transcript-reconcile.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
  type OpenClawAgentDatabaseOptions,
} from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";

const note = vi.hoisted(() => vi.fn());

vi.mock("../../packages/terminal-core/src/note.js", () => ({ note }));

import { ReadOnlySqliteTranscriptReader } from "./doctor-session-sqlite-transcript-readers.js";
import { noteSessionTranscriptHeaderHealth } from "./doctor-session-transcript-headers.js";
import { noteSessionTranscriptLabelHealth } from "./doctor-session-transcript-labels.js";

const AGENT_ID = "main";
const TIMESTAMP = "2026-07-15T21:23:03.000Z";
const LEGACY_CONTENT = [
  "Conversation info (untrusted metadata):",
  "```json",
  '{"chat_type":"direct"}',
  "```",
  "",
  "actual user question",
].join("\n");

function message(id: string, content: string, parentId: string | null = null): TranscriptEvent {
  return {
    type: "message",
    id,
    parentId,
    timestamp: TIMESTAMP,
    message: { role: "user", content },
  } as TranscriptEvent;
}

describe("doctor transcript passes after a completed pass", () => {
  let state: OpenClawTestState;
  let cfg: OpenClawConfig;
  let database: OpenClawAgentDatabaseOptions;

  beforeEach(async () => {
    note.mockClear();
    state = await createOpenClawTestState({
      layout: "state-only",
      prefix: "openclaw-doctor-transcript-passes-",
    });
    cfg = { agents: { list: [{ id: AGENT_ID, workspace: state.workspaceDir }] } };
    database = { agentId: AGENT_ID, env: state.env };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await waitForSessionTranscriptIndexReconcile(database);
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();
    await state.cleanup();
  });

  function appendSession(sessionId: string, events: readonly TranscriptEvent[]) {
    runOpenClawAgentWriteTransaction((writer) => {
      expect(
        appendTranscriptEventsInTransaction(
          writer,
          { ...database, sessionId, sessionKey: `agent:main:${sessionId}` },
          events,
        ),
      ).toBe(events.length);
    }, database);
  }

  function header(sessionId: string): TranscriptEvent {
    return { type: "session", version: 3, id: sessionId, timestamp: TIMESTAMP } as TranscriptEvent;
  }

  it("does not rescan unchanged labels, yet rewrites a legacy row written later", async () => {
    appendSession("clean-session", [header("clean-session"), message("clean-user", "plain")]);
    const snapshots = vi.spyOn(ReadOnlySqliteTranscriptReader.prototype, "repairSnapshot");

    await noteSessionTranscriptLabelHealth({ cfg, env: state.env, shouldRepair: true });
    expect(snapshots).toHaveBeenCalledTimes(1);
    snapshots.mockClear();
    await noteSessionTranscriptLabelHealth({ cfg, env: state.env, shouldRepair: true });
    expect(snapshots).not.toHaveBeenCalled();

    appendSession("later-session", [
      header("later-session"),
      message("later-user", LEGACY_CONTENT),
    ]);
    snapshots.mockClear();
    await noteSessionTranscriptLabelHealth({ cfg, env: state.env, shouldRepair: true });

    expect(snapshots.mock.calls.map((call) => call[0])).toEqual(["later-session"]);
    const events = readTranscriptSnapshot(
      openOpenClawAgentDatabase(database),
      "later-session",
    ).events;
    const content = (events[1] as { message?: { content?: unknown } }).message?.content;
    expect(content).toContain(`Conversation info: ${INBOUND_CONTEXT_MARKER}`);
  });

  it("keeps rescanning while a report-only run leaves legacy labels in place", async () => {
    appendSession("legacy-session", [
      header("legacy-session"),
      message("legacy-user", LEGACY_CONTENT),
    ]);
    const snapshots = vi.spyOn(ReadOnlySqliteTranscriptReader.prototype, "repairSnapshot");

    await noteSessionTranscriptLabelHealth({ cfg, env: state.env, shouldRepair: false });
    snapshots.mockClear();
    note.mockClear();
    await noteSessionTranscriptLabelHealth({ cfg, env: state.env, shouldRepair: true });

    expect(snapshots).toHaveBeenCalledTimes(1);
    expect(note).toHaveBeenCalledWith(
      "- Rewrote legacy inbound-context labels in 1 session (1 event).",
      "Session transcript labels",
    );
  });

  it("does not re-read unchanged headers, yet repairs a headerless transcript written later", async () => {
    const storePath = path.join(state.sessionsDir(AGENT_ID), "sessions.json");
    const scope = (sessionId: string) => ({
      agentId: AGENT_ID,
      env: state.env,
      sessionId,
      sessionKey: `agent:main:${sessionId}`,
      storePath,
    });
    await upsertSessionEntryCore(scope("headered-session"), {
      sessionId: "headered-session",
      updatedAt: 10,
    });
    expect(
      replaceTranscriptEventsSync(scope("headered-session"), [
        header("headered-session"),
        message("headered-user", "hello"),
      ]),
    ).toBe(true);
    const snapshots = vi.spyOn(ReadOnlySqliteTranscriptReader.prototype, "headerlessSnapshot");

    await noteSessionTranscriptHeaderHealth({ cfg, env: state.env, shouldRepair: true });
    expect(snapshots).toHaveBeenCalledTimes(1);
    snapshots.mockClear();
    await noteSessionTranscriptHeaderHealth({ cfg, env: state.env, shouldRepair: true });
    expect(snapshots).not.toHaveBeenCalled();

    await upsertSessionEntryCore(scope("headerless-session"), {
      sessionId: "headerless-session",
      updatedAt: 10,
    });
    expect(
      replaceTranscriptEventsSync(scope("headerless-session"), [
        message("headerless-user", "later headerless history"),
      ]),
    ).toBe(true);
    snapshots.mockClear();
    await expect(
      noteSessionTranscriptHeaderHealth({ cfg, env: state.env, shouldRepair: true }),
    ).resolves.toEqual({ found: 1, repaired: 1 });
    expect(snapshots.mock.calls.map((call) => call[0])).toEqual(["headerless-session"]);
  });
});
