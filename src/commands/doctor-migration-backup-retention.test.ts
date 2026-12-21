import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { validateConfigObjectRaw } from "../config/validation.js";
import {
  listSessionSqliteMigrationManifestPaths,
  readSessionSqliteMigrationManifest,
  writeSessionSqliteMigrationManifest,
} from "../infra/session-sqlite-migration-manifest.js";
import { defaultRuntime } from "../runtime.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { recordDoctorMigrationBackups } from "./doctor-migration-backup-artifacts.js";
import { doctorMigrationBackupPath } from "./doctor-migration-backup-names.js";
import { releaseSupersededDoctorMigrationBackups } from "./doctor-migration-backup-release.js";
import { inspectSessionSqliteRecovery } from "./doctor-session-sqlite-recovery-inventory.js";
import { retireSessionSqliteRecovery } from "./doctor-session-sqlite-retirement.js";
import { withDoctorSqliteMaintenanceLock } from "./doctor-sqlite-maintenance-lock.js";

// Installs that move between releases without `openclaw update` (a container image swap,
// for one) still run Doctor's startup migration, which keeps a full image of each database
// it migrates. Those images must not pile up beside the live database forever: the newest
// `session.maintenance.keepMigrationBackups` verified ones (default 2) stay as rollback points.

afterEach(() => {
  vi.restoreAllMocks();
});

function withState(run: (state: OpenClawTestState) => Promise<void>) {
  vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  return withOpenClawTestState(
    { layout: "split", prefix: "migration-backup-retention-", scenario: "minimal" },
    async (state) => {
      try {
        await run(state);
      } finally {
        await closeOpenClawAgentDatabasesAsync(state.stateDir);
        await closeOpenClawStateDatabaseAsync();
      }
    },
  );
}

function agentPath(state: OpenClawTestState) {
  return path.join(state.agentDir(), "openclaw-agent.sqlite");
}

/**
 * One startup migration outside any update: Doctor keeps a verified image, migrates, and
 * records the migrated database as verified. Nothing tags it with an update run.
 */
async function startupMigration(
  state: OpenClawTestState,
  at: number,
  verification: "passed" | "failed" | "unverified" = "passed",
) {
  const database = agentPath(state);
  openOpenClawAgentDatabase({ agentId: "main", path: database, env: state.env });
  await closeOpenClawAgentDatabasesAsync(state.stateDir);
  await closeOpenClawStateDatabaseAsync();
  const backupId = randomUUID();
  const archivePath = doctorMigrationBackupPath(database, backupId, "full");
  const before = new Set(listSessionSqliteMigrationManifestPaths(state.env));
  await withDoctorSqliteMaintenanceLock({
    env: state.env,
    operation: "fixture migration",
    run: () => {
      fs.copyFileSync(database, archivePath);
      using clock = vi.spyOn(Date, "now");
      clock.mockReturnValue(at);
      recordDoctorMigrationBackups(state.env, backupId, [
        { path: database, identity: fs.statSync(database, { bigint: true }), archivePath },
      ]);
    },
  });
  const manifestPath = listSessionSqliteMigrationManifestPaths(state.env).find(
    (candidate) => !before.has(candidate),
  );
  // What completeDoctorMigrationBackups records once the migrated database verifies.
  const manifest = readSessionSqliteMigrationManifest(manifestPath!)!;
  expect(manifest.updateRunId).toBeUndefined();
  if (verification === "unverified") {
    // Doctor never recorded the migrated database as verified.
    return archivePath;
  }
  for (const target of manifest.targets) {
    target.validationBeforeArchive = verification;
  }
  manifest.completedAt = new Date(at + 1_000).toISOString();
  writeSessionSqliteMigrationManifest({ manifest, manifestPath: manifestPath! });
  return archivePath;
}

async function cleanUp(state: OpenClawTestState, cfg: OpenClawConfig = {}) {
  await closeOpenClawAgentDatabasesAsync(state.stateDir);
  await closeOpenClawStateDatabaseAsync();
  return retireSessionSqliteRecovery({
    env: state.env,
    preview: await inspectSessionSqliteRecovery({ cfg, env: state.env }),
    readConfig: async () => cfg,
    confirm: async () => true,
  });
}

/** Startup migrations a minute apart, oldest first. */
async function startupMigrations(
  state: OpenClawTestState,
  verifications: Array<"passed" | "failed" | "unverified">,
) {
  const now = Date.now();
  const archives: string[] = [];
  for (const [index, verification] of verifications.entries()) {
    archives.push(
      await startupMigration(state, now - (verifications.length - index) * 60_000, verification),
    );
  }
  return archives;
}

const existing = (archives: string[]) => archives.map((archive) => fs.existsSync(archive));

it("keeps the newest two verified backups by default and releases older ones", async () => {
  await withState(async (state) => {
    const [oldest, middle, newest] = await startupMigrations(state, ["passed", "passed", "passed"]);
    const preview = await inspectSessionSqliteRecovery({ cfg: {}, env: state.env });
    expect(preview.artifacts.find((item) => item.path === oldest)).toMatchObject({
      outcome: "candidate",
      reason: "superseded-by-newer-verified-backup",
    });
    const report = await cleanUp(state);
    expect(report.artifacts.find((item) => item.path === oldest)).toMatchObject({
      outcome: "removed",
    });
    expect(existing([oldest!, middle!, newest!])).toEqual([false, true, true]);
  });
});

it("keeps two verified backups when two are all there is", async () => {
  await withState(async (state) => {
    const archives = await startupMigrations(state, ["passed", "passed"]);
    await cleanUp(state);
    expect(existing(archives)).toEqual([true, true]);
  });
});

it("keeps as many verified backups as session.maintenance.keepMigrationBackups asks", async () => {
  await withState(async (state) => {
    const archives = await startupMigrations(state, ["passed", "passed", "passed", "passed"]);
    await cleanUp(state, { session: { maintenance: { keepMigrationBackups: 3 } } });
    expect(existing(archives)).toEqual([false, true, true, true]);
  });
});

it("does not count a backup whose verification failed", async () => {
  await withState(async (state) => {
    const archives = await startupMigrations(state, ["passed", "passed", "failed"]);
    await cleanUp(state);
    expect(existing(archives)).toEqual([true, true, true]);
  });
});

it("does not count a backup that was never verified", async () => {
  await withState(async (state) => {
    const archives = await startupMigrations(state, ["passed", "passed", "unverified"]);
    await cleanUp(state);
    expect(existing(archives)).toEqual([true, true, true]);
  });
});

it("does not count a backup that no longer matches its recorded content", async () => {
  await withState(async (state) => {
    const archives = await startupMigrations(state, ["passed", "passed", "passed"]);
    // Same length and times, different bytes: the newest image cannot be a rollback point.
    const newest = archives[2]!;
    const stat = fs.statSync(newest);
    const bytes = fs.readFileSync(newest);
    const last = bytes.length - 1;
    bytes.writeUInt8(bytes.readUInt8(last) ^ 0xff, last);
    fs.writeFileSync(newest, bytes);
    fs.utimesSync(newest, stat.atime, stat.mtime);
    await cleanUp(state);
    expect(existing(archives)).toEqual([true, true, true]);
  });
});

it("releases older backups automatically under Doctor's own custody", async () => {
  await withState(async (state) => {
    const [oldest, middle, newest] = await startupMigrations(state, ["passed", "passed", "passed"]);
    const log: string[] = [];
    const released = await withDoctorSqliteMaintenanceLock({
      env: state.env,
      operation: "fixture release",
      run: (authority) =>
        releaseSupersededDoctorMigrationBackups({
          cfg: {},
          env: state.env,
          authority,
          log: (message) => log.push(message),
        }),
    });
    expect(released).toBe(1);
    expect(existing([oldest!, middle!, newest!])).toEqual([false, true, true]);
    expect(log).toEqual([expect.stringContaining(oldest!)]);
  });
});

it("finishes releasing an older backup after its disposal was interrupted", async () => {
  await withState(async (state) => {
    const [oldest, middle, newest] = await startupMigrations(state, ["passed", "passed", "passed"]);
    await closeOpenClawAgentDatabasesAsync(state.stateDir);
    await closeOpenClawStateDatabaseAsync();
    // Retirement records the pending disposal before it claims the file; stop right there.
    const interrupted = await retireSessionSqliteRecovery({
      env: state.env,
      preview: await inspectSessionSqliteRecovery({ cfg: {}, env: state.env }),
      readConfig: async () => ({}),
      confirm: async () => true,
      onProgress: (progress) => {
        if (progress.phase === "claiming") {
          throw new Error("interrupted");
        }
      },
    });
    expect(interrupted.artifacts.find((item) => item.path === oldest)).toMatchObject({
      outcome: "failed",
      detail: expect.stringContaining("interrupted"),
    });
    const states = listSessionSqliteMigrationManifestPaths(state.env).flatMap((manifestPath) =>
      readSessionSqliteMigrationManifest(manifestPath)!.targets.flatMap((target) =>
        target.completedMoves
          .filter((move) => move.archivePath === oldest)
          .map((move) => move.artifact?.disposal.state),
      ),
    );
    expect(states).toEqual(["pending-disposal"]);
    const preview = await inspectSessionSqliteRecovery({ cfg: {}, env: state.env });
    expect(preview.artifacts.find((item) => item.path === oldest)).toMatchObject({
      outcome: "candidate",
      reason: "superseded-by-newer-verified-backup",
    });
    const released = await withDoctorSqliteMaintenanceLock({
      env: state.env,
      operation: "fixture release",
      run: (authority) =>
        releaseSupersededDoctorMigrationBackups({
          cfg: {},
          env: state.env,
          authority,
          log: () => {},
        }),
    });
    expect(released).toBe(1);
    expect(existing([oldest!, middle!, newest!])).toEqual([false, true, true]);
    expect(
      fs.readdirSync(path.dirname(oldest!)).filter((name) => name.startsWith(".cleanup-")),
    ).toEqual([]);
  });
});

it("accepts a non-negative whole keepMigrationBackups and rejects anything else", () => {
  const validate = (keepMigrationBackups: unknown) =>
    validateConfigObjectRaw({ session: { maintenance: { keepMigrationBackups } } }).ok;
  expect(validate(0)).toBe(true);
  expect(validate(5)).toBe(true);
  expect(validate(-1)).toBe(false);
  expect(validate(1.5)).toBe(false);
  expect(validate("2")).toBe(false);
});
