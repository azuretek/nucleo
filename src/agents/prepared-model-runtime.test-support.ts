type PreparedModelRuntimeTestApi = {
  resetPreparedModelRuntimeSnapshotsForTest(): Promise<void>;
  resetPreparedModelRuntimeOwnersForTest(): Promise<void>;
};

type ModelCatalogTestApi = {
  resetModelCatalogBuilderCacheForTest(): void;
};

/** Clears prepared model owners when the production module is loaded in this test worker. */
export async function resetPreparedModelRuntimeSnapshotsForTest(): Promise<void> {
  const api = (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for("openclaw.preparedModelRuntimeTestApi")
  ] as PreparedModelRuntimeTestApi | undefined;
  await api?.resetPreparedModelRuntimeSnapshotsForTest();
}

/**
 * Clears prepared model owners between tests but keeps the warm shared catalog worker, which
 * production starts once per Gateway. A cold worker inside a timed request is not under test.
 */
export async function resetPreparedModelRuntimeOwnersForTest(): Promise<void> {
  const api = (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for("openclaw.preparedModelRuntimeTestApi")
  ] as PreparedModelRuntimeTestApi | undefined;
  await api?.resetPreparedModelRuntimeOwnersForTest();
}

export async function resetPreparedModelCatalogStateForTest(): Promise<void> {
  await resetPreparedModelRuntimeSnapshotsForTest();
  const api = (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for("openclaw.modelCatalogTestApi")
  ] as ModelCatalogTestApi | undefined;
  api?.resetModelCatalogBuilderCacheForTest();
}
