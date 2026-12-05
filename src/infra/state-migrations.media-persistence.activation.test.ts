import { afterEach, describe, expect, it } from "vitest";
import { makeTempDir } from "../../test/helpers/temp-dir.js";
import { hasRevokedOpenClawAgentDatabaseValidation } from "../state/openclaw-agent-db-validation-cache.js";
import {
  closeOpenClawAgentDatabasesForTest,
  listOpenClawRegisteredAgentDatabases,
  OPENCLAW_AGENT_SCHEMA_VERSION,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { CONTAINER_ACTIVATION_DOCTOR_ENV } from "./container-activation.js";
import {
  canDeferAgentMediaScanForActivation,
  migrateLegacyMediaPersistence,
} from "./state-migrations.media-persistence.js";
import {
  cleanupMediaPersistenceFixtures,
  createEvent,
  createLegacyDatabaseFixture,
  PREVIOUS_VERSION,
  readDatabaseSnapshot,
} from "./state-migrations.media-persistence.test-support.js";

const tempDirs: string[] = [];

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  cleanupMediaPersistenceFixtures(tempDirs);
});

function legacyMediaEvent() {
  return createEvent({
    id: "event-legacy",
    parentId: null,
    timestamp: 1000,
    message: { role: "user", content: "legacy", MediaPath: "/media/a.png", MediaType: "image/png" },
  });
}

function fixture(schemaVersion: number) {
  const stateDir = makeTempDir(tempDirs, "media-activation-");
  const env: NodeJS.ProcessEnv = { OPENCLAW_STATE_DIR: stateDir };
  const databasePath = createLegacyDatabaseFixture({
    env,
    schemaVersion,
    eventsBySession: { "session-a": [legacyMediaEvent()] },
  });
  return { env, databasePath };
}

function storedMessage(databasePath: string): Record<string, unknown> {
  const [row] = readDatabaseSnapshot(databasePath).rows;
  const event = JSON.parse(row?.event_json ?? "{}") as {
    message?: Record<string, unknown>;
  };
  return event.message ?? {};
}

describe("media persistence scan during container activation", () => {
  it("leaves a current database's full rescan to maintenance and keeps it registered", async () => {
    const { env, databasePath } = fixture(OPENCLAW_AGENT_SCHEMA_VERSION);
    const activation = { ...env, [CONTAINER_ACTIVATION_DOCTOR_ENV]: "1" };
    expect(canDeferAgentMediaScanForActivation({ pathname: databasePath, env: activation })).toBe(
      true,
    );
    const result = await migrateLegacyMediaPersistence({ env: activation });
    expect(result.warnings).toEqual([]);
    expect(result.changes).toEqual([]);
    expect(storedMessage(databasePath)).toMatchObject({ MediaPath: "/media/a.png" });
    expect(listOpenClawRegisteredAgentDatabases({ env }).map((entry) => entry.path)).toContain(
      databasePath,
    );
  });

  it("leaves a registered database's validation intact, so its next open skips the full integrity gate", async () => {
    const { env, databasePath } = fixture(OPENCLAW_AGENT_SCHEMA_VERSION);
    openOpenClawAgentDatabase({ agentId: "main", env });
    closeOpenClawAgentDatabasesForTest();
    expect(hasRevokedOpenClawAgentDatabaseValidation(databasePath)).toBe(false);
    await migrateLegacyMediaPersistence({
      env: { ...env, [CONTAINER_ACTIVATION_DOCTOR_ENV]: "1" },
    });
    expect(hasRevokedOpenClawAgentDatabaseValidation(databasePath)).toBe(false);
  });

  it("still runs the full rescan for an ordinary Doctor run", async () => {
    const { env, databasePath } = fixture(OPENCLAW_AGENT_SCHEMA_VERSION);
    expect(canDeferAgentMediaScanForActivation({ pathname: databasePath, env })).toBe(false);
    const result = await migrateLegacyMediaPersistence({ env });
    expect(result.changes).toEqual([
      expect.stringContaining(
        `Migrated media persistence in ${databasePath}: 1 transcript session(s)`,
      ),
    ]);
    expect(storedMessage(databasePath)).not.toHaveProperty("MediaPath");
  });

  it("never defers a schema upgrade, which correctness depends on", async () => {
    const { env, databasePath } = fixture(PREVIOUS_VERSION);
    const activation = { ...env, [CONTAINER_ACTIVATION_DOCTOR_ENV]: "1" };
    expect(canDeferAgentMediaScanForActivation({ pathname: databasePath, env: activation })).toBe(
      false,
    );
    const result = await migrateLegacyMediaPersistence({ env: activation });
    expect(result.changes).toContain(
      `Upgraded agent database schema in ${databasePath}: v${PREVIOUS_VERSION} -> v${OPENCLAW_AGENT_SCHEMA_VERSION}.`,
    );
    expect(storedMessage(databasePath)).not.toHaveProperty("MediaPath");
  });
});
