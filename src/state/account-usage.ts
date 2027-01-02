import {
  registerAccountUsageSink,
  type AccountUsageSinkEvent,
  type DiagnosticAccountUsagePrivateData,
} from "../infra/diagnostic-events.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import type {
  AccountUsageQuery,
  AccountUsageRecord,
  AccountUsageTotal,
} from "./account-usage.kernel.js";
import type { OpenClawStateDatabaseOptions } from "./openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "./openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";

const log = createSubsystemLogger("usage/accounts");

/** Ledger rows older than this are pruned by gateway maintenance. */
export const ACCOUNT_USAGE_RETENTION_MS = 400 * 24 * 60 * 60 * 1000;

/** Builds the ledger row for one settled model run, or nothing when it carries no key. */
export function toAccountUsageRecord(
  event: AccountUsageSinkEvent,
  attribution: DiagnosticAccountUsagePrivateData | undefined,
): AccountUsageRecord | undefined {
  const usageKey = attribution?.usageKey.trim();
  if (!usageKey || event.usageReport?.state === "unavailable") {
    return undefined;
  }
  const profileId = attribution?.profileId?.trim();
  return {
    usageKey,
    ...(profileId ? { profileId } : {}),
    ...(event.agentId ? { agentId: event.agentId } : {}),
    provider: event.provider ?? "",
    model: event.model ?? "",
    inputTokens: event.usage.input ?? 0,
    outputTokens: event.usage.output ?? 0,
    cacheReadTokens: event.usage.cacheRead ?? 0,
    cacheWriteTokens: event.usage.cacheWrite ?? 0,
    ...(typeof event.costUsd === "number" && Number.isFinite(event.costUsd)
      ? { costMicros: Math.round(event.costUsd * 1_000_000) }
      : {}),
    recordedAtMs: event.ts,
  };
}

async function recordAccountUsage(
  record: AccountUsageRecord,
  context: OpenClawStateWorkerContext,
): Promise<boolean> {
  const { executeOpenClawStateWorker } = await import("./openclaw-state-worker-store.js");
  return await executeOpenClawStateWorker(context, {
    type: "accountUsage.record",
    input: record,
  });
}

/** Per-profile totals over a period, read only from the ledger. */
export async function readAccountUsage(
  query: AccountUsageQuery,
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> = {},
): Promise<AccountUsageTotal[]> {
  const context = captureOpenClawStateWorkerContext(options);
  const { executeOpenClawStateWorker } = await import("./openclaw-state-worker-store.js");
  return await executeOpenClawStateWorker(context, { type: "accountUsage.read", input: query });
}

/** Drops ledger rows past retention; called from gateway maintenance. */
export async function pruneAccountUsage(
  nowMs: number,
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> = {},
): Promise<number> {
  const context = captureOpenClawStateWorkerContext(options);
  const { executeOpenClawStateWorker } = await import("./openclaw-state-worker-store.js");
  return await executeOpenClawStateWorker(context, {
    type: "accountUsage.prune",
    input: { beforeMs: nowMs - ACCOUNT_USAGE_RETENTION_MS },
  });
}

/**
 * Counts each settled run once against the profile that admitted it, whether or not diagnostics
 * are enabled. Failures never reach the run.
 */
export function registerAccountUsageTracking(
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> = {},
): () => Promise<void> {
  const context = captureOpenClawStateWorkerContext(options);
  const work = new AsyncWorkScope();
  let closing: Promise<void> | undefined;
  const unregister = registerAccountUsageSink((event, attribution) => {
    if (closing) {
      return;
    }
    const record = toAccountUsageRecord(event, attribution);
    if (!record) {
      return;
    }
    void work.track(async () => {
      try {
        await recordAccountUsage(record, context);
      } catch (error) {
        log.warn(`failed to record account usage: ${String(error)}`);
      }
    });
  });
  return () => {
    unregister();
    // Stop acceptance first; closing the scope must not cancel accepted persistence.
    return (closing ??= AsyncWorkScope.runWhenAllIdle(
      () => [work],
      () => work.drain(),
    ));
  };
}
