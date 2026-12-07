import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  recordTranscriptPassComplete,
  resolveTranscriptPassScope,
  TRANSCRIPT_PASS_WATERMARKS_FILE,
  type TranscriptPassScope,
} from "./doctor-transcript-pass-watermarks.js";

const PASS = "test-pass/v1";
const dirs: string[] = [];
const open: DatabaseSync[] = [];

afterEach(() => {
  for (const db of open.splice(0)) {
    db.close();
  }
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** What a pass would do: skip, scan rows after a rowid, or scan everything. */
function plan(scope: TranscriptPassScope): "skip" | number | "all" {
  if (scope.complete) {
    return "skip";
  }
  return scope.sinceRowid ?? "all";
}

function setup() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-pass-"));
  dirs.push(stateDir);
  const sqlitePath = path.join(stateDir, "agent.sqlite");
  const db = new DatabaseSync(sqlitePath);
  open.push(db);
  db.exec(
    "CREATE TABLE transcript_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT, PRIMARY KEY (session_id, seq))",
  );
  const env: NodeJS.ProcessEnv = { OPENCLAW_STATE_DIR: stateDir };
  const insert = (sessionId: string, seq: number) =>
    db.prepare("INSERT INTO transcript_events VALUES (?, ?, '{}')").run(sessionId, seq);
  const scope = () => resolveTranscriptPassScope({ db, sqlitePath, passId: PASS, env });
  const complete = (resolved = scope()) =>
    recordTranscriptPassComplete({ sqlitePath, passId: PASS, env, scope: resolved, now: () => 1 });
  return { db, env, insert, scope, complete, sqlitePath, stateDir };
}

describe("doctor transcript pass watermarks", () => {
  it("scans everything until a pass completes, then nothing until rows are added", () => {
    const { insert, scope, complete } = setup();
    insert("a", 1);
    insert("a", 2);
    expect(plan(scope())).toBe("all");

    complete();
    expect(plan(scope())).toBe("skip");

    insert("b", 1);
    expect(plan(scope())).toBe(2);
    complete();
    expect(plan(scope())).toBe("skip");
  });

  it("keeps passes apart and records nothing for an empty table", () => {
    const { db, insert, scope, complete, sqlitePath, env } = setup();
    complete();
    expect(plan(scope())).toBe("all");
    insert("a", 1);
    complete();
    expect(plan(scope())).toBe("skip");
    expect(plan(resolveTranscriptPassScope({ db, sqlitePath, passId: "other-pass/v1", env }))).toBe(
      "all",
    );
  });

  it("scans in full again when the marked row is gone, even if a newer row reuses its rowid", () => {
    const { db, insert, scope, complete } = setup();
    insert("a", 1);
    insert("a", 2);
    complete();
    db.prepare("DELETE FROM transcript_events WHERE session_id = 'a' AND seq = 2").run();
    // SQLite hands the freed top rowid to the next insert, at the recorded mark.
    insert("legacy", 1);
    expect(plan(scope())).toBe("all");
  });

  it("scans in full again when the database file is replaced, as a restore does", () => {
    const { db, insert, complete, sqlitePath, env } = setup();
    insert("a", 1);
    complete();
    db.close();
    open.splice(open.indexOf(db), 1);
    const copy = `${sqlitePath}.copy`;
    fs.copyFileSync(sqlitePath, copy);
    fs.renameSync(copy, sqlitePath);
    const reopened = new DatabaseSync(sqlitePath);
    open.push(reopened);
    expect(plan(resolveTranscriptPassScope({ db: reopened, sqlitePath, passId: PASS, env }))).toBe(
      "all",
    );
  });

  it("treats an unreadable record as no record", () => {
    const { insert, scope, complete, stateDir } = setup();
    insert("a", 1);
    complete();
    fs.writeFileSync(path.join(stateDir, TRANSCRIPT_PASS_WATERMARKS_FILE), "{not json");
    expect(plan(scope())).toBe("all");
  });
});
