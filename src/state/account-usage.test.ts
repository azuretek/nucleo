import { describe, expect, it } from "vitest";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { toAccountUsageRecord } from "./account-usage.js";
import {
  pruneAccountUsageInDatabase,
  readAccountUsageInDatabase,
  recordAccountUsageInDatabase,
  type AccountUsageRecord,
} from "./account-usage.kernel.js";
import { closeOpenClawStateDatabaseAsync, openOpenClawStateDatabase } from "./openclaw-state-db.js";

const run = (
  usageKey: string,
  profileId: string | undefined,
  tokens: { input: number; output: number; costMicros?: number },
  recordedAtMs = 1_000,
): AccountUsageRecord => ({
  usageKey,
  ...(profileId ? { profileId } : {}),
  agentId: "main",
  provider: "anthropic",
  model: "claude",
  inputTokens: tokens.input,
  outputTokens: tokens.output,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  ...(tokens.costMicros !== undefined ? { costMicros: tokens.costMicros } : {}),
  recordedAtMs,
});

const everything = { startMs: 0, endMs: Number.MAX_SAFE_INTEGER };

describe("account usage ledger", () => {
  it("charges each run only to the profile that admitted it", async () => {
    const state = await createOpenClawTestState({ layout: "state-only" });
    try {
      const { db } = openOpenClawStateDatabase();
      const record = (row: AccountUsageRecord) =>
        runSqliteImmediateTransactionSync(db, () => recordAccountUsageInDatabase(db, row));
      record(run("run-a1", "alice", { input: 100, output: 10, costMicros: 5 }));
      record(run("run-a2", "alice", { input: 200, output: 20, costMicros: 7 }));
      record(run("run-b1", "bob", { input: 1, output: 2 }));

      expect(readAccountUsageInDatabase(db, { ...everything, profileId: "alice" })).toEqual([
        {
          profileId: "alice",
          provider: "anthropic",
          runs: 2,
          pricedRuns: 2,
          inputTokens: 300,
          outputTokens: 30,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costMicros: 12,
        },
      ]);
      expect(readAccountUsageInDatabase(db, { ...everything, profileId: "bob" })).toEqual([
        {
          profileId: "bob",
          provider: "anthropic",
          runs: 1,
          pricedRuns: 0,
          inputTokens: 1,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costMicros: null,
        },
      ]);
    } finally {
      await state.cleanup();
    }
  });

  it("counts a replayed run once", async () => {
    const state = await createOpenClawTestState({ layout: "state-only" });
    try {
      const { db } = openOpenClawStateDatabase();
      const record = (row: AccountUsageRecord) =>
        runSqliteImmediateTransactionSync(db, () => recordAccountUsageInDatabase(db, row));
      expect(record(run("run-1", "alice", { input: 100, output: 10 }))).toBe(true);
      expect(record(run("run-1", "alice", { input: 100, output: 10 }))).toBe(false);
      expect(readAccountUsageInDatabase(db, everything)).toMatchObject([
        { profileId: "alice", runs: 1, inputTokens: 100, outputTokens: 10 },
      ]);
    } finally {
      await state.cleanup();
    }
  });

  it("says how many runs carried a price, so a partial cost is not read as the whole", async () => {
    const state = await createOpenClawTestState({ layout: "state-only" });
    try {
      const { db } = openOpenClawStateDatabase();
      runSqliteImmediateTransactionSync(db, () => {
        recordAccountUsageInDatabase(
          db,
          run("priced", "alice", { input: 1, output: 1, costMicros: 5 }),
        );
        recordAccountUsageInDatabase(db, run("unpriced", "alice", { input: 1, output: 1 }));
      });
      expect(readAccountUsageInDatabase(db, everything)).toMatchObject([
        { profileId: "alice", runs: 2, pricedRuns: 1, costMicros: 5 },
      ]);
    } finally {
      await state.cleanup();
    }
  });

  it("keeps its counts across a restart", async () => {
    const state = await createOpenClawTestState({ layout: "state-only" });
    try {
      const first = openOpenClawStateDatabase();
      runSqliteImmediateTransactionSync(first.db, () =>
        recordAccountUsageInDatabase(first.db, run("run-1", "alice", { input: 40, output: 4 })),
      );
      await closeOpenClawStateDatabaseAsync();
      const reopened = openOpenClawStateDatabase();
      expect(readAccountUsageInDatabase(reopened.db, everything)).toMatchObject([
        { profileId: "alice", runs: 1, inputTokens: 40, outputTokens: 4 },
      ]);
    } finally {
      await state.cleanup();
    }
  });

  it("keeps runs with no profile in the unattributed bucket", async () => {
    const state = await createOpenClawTestState({ layout: "state-only" });
    try {
      const { db } = openOpenClawStateDatabase();
      runSqliteImmediateTransactionSync(db, () => {
        recordAccountUsageInDatabase(db, run("system-1", undefined, { input: 9, output: 1 }));
        recordAccountUsageInDatabase(db, run("run-1", "alice", { input: 1, output: 1 }));
      });
      expect(readAccountUsageInDatabase(db, { ...everything, profileId: null })).toMatchObject([
        { profileId: null, runs: 1, inputTokens: 9 },
      ]);
    } finally {
      await state.cleanup();
    }
  });

  it("reads an inclusive period and prunes rows before a cutoff", async () => {
    const state = await createOpenClawTestState({ layout: "state-only" });
    try {
      const { db } = openOpenClawStateDatabase();
      runSqliteImmediateTransactionSync(db, () => {
        recordAccountUsageInDatabase(db, run("old", "alice", { input: 1, output: 0 }, 100));
        recordAccountUsageInDatabase(db, run("last", "alice", { input: 2, output: 0 }, 200));
        recordAccountUsageInDatabase(db, run("after", "alice", { input: 4, output: 0 }, 201));
      });
      // A usage date range ends at its last millisecond, so a run recorded then still counts.
      expect(readAccountUsageInDatabase(db, { startMs: 100, endMs: 200 })).toMatchObject([
        { runs: 2, inputTokens: 3 },
      ]);
      expect(
        runSqliteImmediateTransactionSync(db, () => pruneAccountUsageInDatabase(db, 200)),
      ).toBe(1);
      expect(readAccountUsageInDatabase(db, everything)).toMatchObject([
        { runs: 2, inputTokens: 6 },
      ]);
    } finally {
      await state.cleanup();
    }
  });

  it("reads nothing from a store that never counted", async () => {
    const state = await createOpenClawTestState({ layout: "state-only" });
    try {
      const { db } = openOpenClawStateDatabase();
      expect(readAccountUsageInDatabase(db, everything)).toEqual([]);
    } finally {
      await state.cleanup();
    }
  });
});

describe("toAccountUsageRecord", () => {
  const event = {
    type: "model.usage" as const,
    seq: 1,
    ts: 5_000,
    agentId: "main",
    provider: "openai",
    model: "gpt",
    usage: { input: 10, output: 3, cacheRead: 2, cacheWrite: 1 },
    costUsd: 0.0125,
  };

  it("charges the attributed profile and prices in micros", () => {
    expect(toAccountUsageRecord(event, { usageKey: "run-1", profileId: "alice" })).toEqual({
      usageKey: "run-1",
      profileId: "alice",
      agentId: "main",
      provider: "openai",
      model: "gpt",
      inputTokens: 10,
      outputTokens: 3,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      costMicros: 12_500,
      recordedAtMs: 5_000,
    });
  });

  it("skips an event with no key, since it could not be counted once", () => {
    expect(toAccountUsageRecord(event, undefined)).toBeUndefined();
    expect(toAccountUsageRecord(event, { usageKey: "  " })).toBeUndefined();
  });

  it("skips a completion whose usage the provider did not report", () => {
    expect(
      toAccountUsageRecord(
        { ...event, usageReport: { state: "unavailable" } },
        { usageKey: "completion:c:a" },
      ),
    ).toBeUndefined();
  });
});
