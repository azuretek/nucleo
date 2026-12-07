// Completed full-history transcript passes record how far they scanned, so a restart rescans only
// rows written since instead of every event in every session.
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveStateDir } from "../config/state-dir.js";

/** One file per state directory; each agent database is keyed by its resolved path. */
export const TRANSCRIPT_PASS_WATERMARKS_FILE = "doctor-transcript-pass-watermarks.json";

type StoredPass = { maxRowid: number; sessionId: string; seq: number; completedAt: number };
type StoredDatabase = { identity: string; passes: Record<string, StoredPass> };
type StoredWatermarks = { version: 1; databases: Record<string, StoredDatabase> };

/** The newest transcript row a pass covers; recorded only after the pass completes. */
export type TranscriptPassHighWater = { maxRowid: number; sessionId: string; seq: number };

/**
 * What a pass must scan: every row (`sinceRowid` undefined) or only rows after `sinceRowid`.
 * `complete` means nothing was written since the last completed pass, so it can skip outright.
 */
export type TranscriptPassScope = {
  sinceRowid?: number;
  complete: boolean;
  highWater?: TranscriptPassHighWater;
  identity?: string;
};

function watermarksPath(env: NodeJS.ProcessEnv): string {
  return path.join(resolveStateDir(env), TRANSCRIPT_PASS_WATERMARKS_FILE);
}

function databaseKey(sqlitePath: string): string {
  try {
    return fs.realpathSync(sqlitePath);
  } catch {
    return path.resolve(sqlitePath);
  }
}

/** A copied or restored database is a new file, so its earlier passes no longer describe it. */
function databaseIdentity(sqlitePath: string): string | undefined {
  try {
    const stat = fs.statSync(sqlitePath, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
  } catch {
    return undefined;
  }
}

function isStoredPass(value: unknown): value is StoredPass {
  const pass = value as Partial<StoredPass> | null;
  return (
    typeof pass === "object" &&
    pass !== null &&
    Number.isSafeInteger(pass.maxRowid) &&
    typeof pass.sessionId === "string" &&
    Number.isSafeInteger(pass.seq)
  );
}

function readWatermarks(env: NodeJS.ProcessEnv): StoredWatermarks {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(watermarksPath(env), "utf8"),
    ) as Partial<StoredWatermarks>;
    if (parsed.version === 1 && parsed.databases && typeof parsed.databases === "object") {
      return { version: 1, databases: parsed.databases };
    }
  } catch {
    // Missing or unreadable: every pass scans in full, which is always correct.
  }
  return { version: 1, databases: {} };
}

function readHighWater(db: DatabaseSync): TranscriptPassHighWater | undefined {
  const row = db
    .prepare(
      "SELECT rowid AS max_rowid, session_id, seq FROM transcript_events ORDER BY rowid DESC LIMIT 1",
    )
    .get() as { max_rowid?: unknown; session_id?: unknown; seq?: unknown } | undefined;
  if (
    !row ||
    typeof row.max_rowid !== "number" ||
    typeof row.session_id !== "string" ||
    typeof row.seq !== "number"
  ) {
    return undefined;
  }
  return { maxRowid: row.max_rowid, sessionId: row.session_id, seq: row.seq };
}

/**
 * Rows above a recorded high-water mark are exactly the rows written after the pass, as long as
 * the marked row is still in place: SQLite assigns a new row a rowid above the current maximum, so
 * nothing lands below the mark while the marked row survives. A removed or renumbered mark, a
 * different file, or a different pass version falls back to a full scan.
 */
export function resolveTranscriptPassScope(params: {
  db: DatabaseSync;
  sqlitePath: string;
  passId: string;
  env: NodeJS.ProcessEnv;
}): TranscriptPassScope {
  const identity = databaseIdentity(params.sqlitePath);
  let highWater: TranscriptPassHighWater | undefined;
  try {
    highWater = readHighWater(params.db);
  } catch {
    return { complete: false, ...(identity ? { identity } : {}) };
  }
  const base = { ...(identity ? { identity } : {}), ...(highWater ? { highWater } : {}) };
  if (!identity) {
    return { ...base, complete: false };
  }
  const stored = readWatermarks(params.env).databases[databaseKey(params.sqlitePath)];
  const pass = stored?.identity === identity ? stored.passes?.[params.passId] : undefined;
  if (!isStoredPass(pass)) {
    return { ...base, complete: false };
  }
  if (!highWater) {
    // An empty table holds nothing to scan, yet nothing proves the mark either.
    return { ...base, complete: false };
  }
  const marked = params.db
    .prepare("SELECT session_id, seq FROM transcript_events WHERE rowid = ?")
    .get(pass.maxRowid) as { session_id?: unknown; seq?: unknown } | undefined;
  if (marked?.session_id !== pass.sessionId || marked?.seq !== pass.seq) {
    return { ...base, complete: false };
  }
  return {
    ...base,
    sinceRowid: pass.maxRowid,
    complete: highWater.maxRowid === pass.maxRowid,
  };
}

/** Records a pass that finished without a failure; a failed or report-only pass records nothing. */
export function recordTranscriptPassComplete(params: {
  sqlitePath: string;
  passId: string;
  env: NodeJS.ProcessEnv;
  scope: TranscriptPassScope;
  now?: () => number;
}): void {
  const { highWater, identity } = params.scope;
  if (!highWater || !identity || databaseIdentity(params.sqlitePath) !== identity) {
    return;
  }
  const file = watermarksPath(params.env);
  const watermarks = readWatermarks(params.env);
  const key = databaseKey(params.sqlitePath);
  const existing = watermarks.databases[key];
  const passes = existing?.identity === identity ? { ...existing.passes } : {};
  passes[params.passId] = { ...highWater, completedAt: (params.now ?? Date.now)() };
  watermarks.databases[key] = { identity, passes };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(watermarks, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch {
    // Unrecorded means the next activation scans in full again; never a correctness problem.
  }
}
