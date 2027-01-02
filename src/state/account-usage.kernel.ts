import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { createSqliteSchemaEnsurer } from "../infra/sqlite-schema-ensure.js";
import { ensureStatePostgresFragment } from "./openclaw-state-db-engine.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import type { DB } from "./openclaw-state-db.generated.js";
import { getOpenClawStateFeatureSchemaSql } from "./openclaw-state-feature-schema.js";

type AccountUsageDatabase = Pick<DB, "account_usage_runs">;

/** One settled run or isolated completion, charged to the profile that admitted it. */
export type AccountUsageRecord = {
  /** The run id, or the completion and attempt ids; a second record with the same key is ignored. */
  usageKey: string;
  /** The admitted requester; absent for system runs and senders not linked to a profile. */
  profileId?: string;
  agentId?: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Present only where the gateway prices the model. */
  costMicros?: number;
  recordedAtMs: number;
};

export type AccountUsageQuery = {
  startMs: number;
  endMs: number;
  /** Restrict to one profile; `null` selects the unattributed bucket. */
  profileId?: string | null;
};

export type AccountUsageTotal = {
  /** `null` is the unattributed bucket. */
  profileId: string | null;
  provider: string;
  runs: number;
  /** Runs that carried a price; fewer than `runs` makes `costMicros` a lower bound. */
  pricedRuns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Sum over the runs that carried a price; `null` when none did. */
  costMicros: number | null;
};

const ensureAccountUsageSchema = createSqliteSchemaEnsurer(
  () => getOpenClawStateFeatureSchemaSql("account_usage_runs"),
  { tables: ["account_usage_runs"], indexes: ["idx_account_usage_runs_profile_time"] },
);

function nonNegativeInteger(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/** Returns false when the key was already recorded, so a replayed event never counts twice. */
export function recordAccountUsageInDatabase(
  db: EngineConnection,
  record: AccountUsageRecord,
): boolean {
  if (isPostgresSqlConnection(db)) {
    ensureStatePostgresFragment(db, "account_usage_runs");
  } else {
    ensureAccountUsageSchema(db);
  }
  const kysely = getNodeSqliteKysely<AccountUsageDatabase>(db);
  const { numAffectedRows } = executeSqliteQuerySync(
    db,
    kysely
      .insertInto("account_usage_runs")
      .values({
        usage_key: record.usageKey,
        profile_id: record.profileId ?? null,
        agent_id: record.agentId ?? null,
        provider: record.provider,
        model: record.model,
        input_tokens: nonNegativeInteger(record.inputTokens),
        output_tokens: nonNegativeInteger(record.outputTokens),
        cache_read_tokens: nonNegativeInteger(record.cacheReadTokens),
        cache_write_tokens: nonNegativeInteger(record.cacheWriteTokens),
        cost_micros: record.costMicros === undefined ? null : nonNegativeInteger(record.costMicros),
        recorded_at_ms: record.recordedAtMs,
      })
      .onConflict((conflict) => conflict.column("usage_key").doNothing()),
  );
  return Number(numAffectedRows ?? 0) > 0;
}

/**
 * Totals per profile and provider over `[startMs, endMs]`, inclusive like every usage date range
 * (a day ends at its last millisecond); a store that never counted has no table.
 */
export function readAccountUsageInDatabase(
  db: EngineConnection,
  query: AccountUsageQuery,
): AccountUsageTotal[] {
  if (!tableExists(db, "account_usage_runs")) {
    return [];
  }
  const kysely = getNodeSqliteKysely<AccountUsageDatabase>(db);
  let select = kysely
    .selectFrom("account_usage_runs")
    .select((eb) => [
      "profile_id",
      "provider",
      eb.fn.countAll<number | string>().as("runs"),
      eb.fn.count<number | string>("cost_micros").as("priced_runs"),
      eb.fn.sum<number | string | null>("input_tokens").as("input_tokens"),
      eb.fn.sum<number | string | null>("output_tokens").as("output_tokens"),
      eb.fn.sum<number | string | null>("cache_read_tokens").as("cache_read_tokens"),
      eb.fn.sum<number | string | null>("cache_write_tokens").as("cache_write_tokens"),
      eb.fn.sum<number | string | null>("cost_micros").as("cost_micros"),
    ])
    .where("recorded_at_ms", ">=", query.startMs)
    .where("recorded_at_ms", "<=", query.endMs);
  if (query.profileId === null) {
    select = select.where("profile_id", "is", null);
  } else if (query.profileId !== undefined) {
    select = select.where("profile_id", "=", query.profileId);
  }
  const { rows } = executeSqliteQuerySync(
    db,
    select.groupBy(["profile_id", "provider"]).orderBy("profile_id").orderBy("provider"),
  );
  // PostgreSQL returns bigint aggregates as text.
  return rows.map((row) => ({
    profileId: row.profile_id,
    provider: row.provider,
    runs: Number(row.runs),
    pricedRuns: Number(row.priced_runs),
    inputTokens: Number(row.input_tokens ?? 0),
    outputTokens: Number(row.output_tokens ?? 0),
    cacheReadTokens: Number(row.cache_read_tokens ?? 0),
    cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
    costMicros: row.cost_micros === null ? null : Number(row.cost_micros),
  }));
}

/** Drops rows recorded before `beforeMs`; returns how many went. */
export function pruneAccountUsageInDatabase(db: EngineConnection, beforeMs: number): number {
  if (!tableExists(db, "account_usage_runs")) {
    return 0;
  }
  const kysely = getNodeSqliteKysely<AccountUsageDatabase>(db);
  const { numAffectedRows } = executeSqliteQuerySync(
    db,
    kysely.deleteFrom("account_usage_runs").where("recorded_at_ms", "<", beforeMs),
  );
  return Number(numAffectedRows ?? 0);
}
