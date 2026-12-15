import path from "node:path";
import { getGatewayRequestLogContext } from "../../gateway/request-log-context.js";
import type { SessionArtifactReadResult } from "../../gateway/session-artifact-read.js";
import type { PreparedSessionHistoryReadTarget } from "../../gateway/session-history-read.types.js";
import type {
  ReadRecentSessionMessagesResult,
  ReadSessionMessageByIdResult,
  ReadSessionMessagesAroundIdResult,
  ReadSessionMessagesResult,
} from "../../gateway/session-transcript-read-kernel.js";
import { prepareGatewaySessionStoreReadSourcesAsync } from "../../gateway/session-utils-store-sources.js";
import {
  DEFAULT_WORKER_PENDING_BYTES,
  DEFAULT_WORKER_PENDING_TASKS,
} from "../../infra/worker-task-capacity.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { readSessionTranscriptUpdateVersion } from "../../sessions/transcript-events.js";
import {
  createOpenClawAgentDatabasePathMatcher,
  resolveOpenClawAgentSqlitePath,
} from "../../state/openclaw-agent-db.paths.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { getRuntimeConfig } from "../config.js";
import type { SessionTranscriptReadScope } from "./session-accessor.js";
import {
  prepareSqliteTranscriptReadScope,
  resolveSqliteScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { prepareSessionTranscriptReadTargetCore } from "./session-accessor.transcript-read-target.js";
import { readRestoredSessionTranscript } from "./session-cold-storage-read.js";
import { resolveSessionHistoryReadLane } from "./session-history-read-lane.js";
import { createSharedHistoryReads } from "./session-history-read-sharing.js";
import type {
  ChatHistoryPage,
  SessionHistoryDelta,
  SessionHistoryTranscriptBinding,
  SessionHistorySnapshot,
  SessionHistoryWorkerRequest,
  SessionHistoryWorkerResult,
} from "./session-history-types.js";
import { SessionHistoryDeltaPreparationError } from "./session-history-worker-errors.js";
import { isSessionTranscriptProjectionUnavailableError } from "./session-transcript-projection-error.js";
import { resolveSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import {
  startSessionTranscriptIndexReconcile,
  waitForSessionTranscriptProjection,
} from "./session-transcript-reconcile.js";
import { maintenanceLane } from "./session-transcript-worker-resources.js";
import {
  withSessionHistoryWorkerDatabase,
  type SessionHistoryWorkerDatabase,
} from "./session-transcript-worker-runtime.js";
import type {
  SessionColdMetadataWorkerInput,
  SessionColdMetadataWorkerResult,
  SessionTranscriptHistoryWorkerInput,
} from "./session-transcript-worker.types.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";

/** This admission refuses before any worker pool sees the read, so it names itself as the pool. */
const SESSION_HISTORY_ADMISSION_POOL = "Session history admission";

function sessionHistoryAdmissionRefused(limit: string): WorkerTaskError {
  return new WorkerTaskError(`worker task capacity reached [${limit}]`, "overloaded", {
    pool: SESSION_HISTORY_ADMISSION_POOL,
    queuedMs: 0,
    runMs: 0,
  });
}

type ForegroundHistoryResult = SessionHistoryWorkerResult | SessionColdMetadataWorkerResult;

type AdmittedSessionHistoryDelta = SessionHistoryDelta & { assertCurrent: () => void };
let pendingHistoryReaders = 0;
let pendingHistoryBytes = 0;

// Identical reads share one worker read: a queued one, or a running one when no transcript write
// has happened since its snapshot began, so a caller never misses a write it already saw.
const sharedHistoryReads = createSharedHistoryReads<ForegroundHistoryResult>({
  currentVersion: readSessionTranscriptUpdateVersion,
  copy: (page) => structuredClone(page),
  copyError: (error, othersRemaining) =>
    othersRemaining && error instanceof SessionHistoryDeltaPreparationError
      ? new SessionHistoryDeltaPreparationError(structuredClone(error.partial))
      : error,
});

function readQueuedHistory(
  input: SessionTranscriptHistoryWorkerInput | SessionColdMetadataWorkerInput,
  key: string,
  owner: SessionHistoryWorkerDatabase,
  signal?: AbortSignal,
): Promise<ForegroundHistoryResult> {
  // One connection keeps at most one read per session waiting; a newer request replaces it.
  const request = getGatewayRequestLogContext();
  return sharedHistoryReads.read(
    key,
    ({ signal: readSignal, started }) =>
      input.kind === "cold-metadata"
        ? owner.readColdMetadata({ sessionId: input.sessionId, env: input.env })
        : owner.run(
            () => {
              started();
              return input;
            },
            key.length * 2,
            readSignal,
          ),
    {
      ...(request?.sessionKey ? { owner: `${request.connId}\u0000${request.sessionKey}` } : {}),
      ...(request?.requestId ? { group: `${request.connId}\u0000${request.requestId}` } : {}),
      ...(signal ? { signal } : {}),
    },
  );
}

function captureHistoryRequest(request: SessionHistoryWorkerRequest): SessionHistoryWorkerRequest {
  if (request.kind !== "rpc" && request.kind !== "http") {
    const target = request.params.target;
    const capturedTarget = {
      ...target,
      sessionEntry: target.sessionEntry ? { sessionId: target.sessionEntry.sessionId } : undefined,
      ...(target.env ? { env: captureSessionTranscriptStorageEnvironment(target.env) } : {}),
    };
    if (request.kind === "artifacts") {
      return {
        kind: request.kind,
        params: { target: capturedTarget, query: structuredClone(request.params.query) },
      };
    }
    if (request.kind === "message-page") {
      return {
        kind: request.kind,
        params: { target: capturedTarget, options: structuredClone(request.params.options) },
      };
    }
    if (request.kind === "around-id") {
      return {
        kind: request.kind,
        params: { target: capturedTarget, options: structuredClone(request.params.options) },
      };
    }
    if (request.kind === "source-messages") {
      return {
        kind: request.kind,
        params: { target: capturedTarget, options: structuredClone(request.params.options) },
      };
    }
    if (request.kind === "recent-page") {
      return {
        kind: request.kind,
        params: { target: capturedTarget, options: structuredClone(request.params.options) },
      };
    }
    if (request.kind === "transcript-binding") {
      return {
        kind: request.kind,
        params: {
          target: capturedTarget,
        },
      };
    }
    if (request.kind === "message-count") {
      return { kind: request.kind, params: { target: capturedTarget } };
    }
    if (request.kind === "message-by-id") {
      return {
        kind: request.kind,
        params: {
          target: capturedTarget,
          messageId: request.params.messageId,
          options: request.params.options ? { ...request.params.options } : undefined,
        },
      };
    }
    if (request.kind === "recent") {
      return {
        kind: "recent",
        params: {
          target: capturedTarget,
          maxMessages: request.params.maxMessages,
          maxLines: request.params.maxLines,
          allowResetArchiveFallback: request.params.allowResetArchiveFallback,
        },
      };
    }
    return request.kind === "delta"
      ? { kind: "delta", params: { target: capturedTarget, limits: { ...request.params.limits } } }
      : {
          kind: "message-lookup",
          params: { target: capturedTarget, messageId: request.params.messageId },
        };
  }
  const entry = request.kind === "rpc" ? request.params.entry : request.params.target.sessionEntry;
  const capturedEntry = entry
    ? {
        sessionId: entry.sessionId,
        updatedAt: entry.updatedAt,
        sessionStartedAt: entry.sessionStartedAt,
      }
    : undefined;
  if (request.kind === "rpc") {
    const params = request.params;
    return {
      kind: "rpc",
      params: {
        encodeResponse: params.encodeResponse,
        entry: capturedEntry,
        provider: params.provider,
        sessionId: params.sessionId,
        storePath: params.storePath,
        sessionAgentId: params.sessionAgentId,
        canonicalKey: params.canonicalKey,
        max: params.max,
        maxHistoryBytes: params.maxHistoryBytes,
        effectiveMaxChars: params.effectiveMaxChars,
        offset: params.offset,
        messageId: params.messageId,
        ignoreCliSessionImports: params.ignoreCliSessionImports,
      },
    };
  }
  const params = request.params;
  return {
    kind: "http",
    params: {
      target: {
        agentId: params.target.agentId,
        sessionEntry: capturedEntry,
        sessionId: params.target.sessionId,
        sessionKey: params.target.sessionKey,
        storePath: params.target.storePath,
        ...(params.target.env
          ? { env: captureSessionTranscriptStorageEnvironment(params.target.env) }
          : {}),
      },
      maxChars: params.maxChars,
      limit: params.limit,
      cursor: params.cursor,
    },
  };
}

export function readSessionHistoryPageInWorker(
  request: Extract<SessionHistoryWorkerRequest, { kind: "artifacts" }>,
  signal?: AbortSignal,
): Promise<SessionArtifactReadResult>;
export function readSessionHistoryPageInWorker(
  request: Extract<SessionHistoryWorkerRequest, { kind: "message-page" | "recent-page" }>,
  signal?: AbortSignal,
): Promise<ReadRecentSessionMessagesResult>;
export function readSessionHistoryPageInWorker(
  request: Extract<SessionHistoryWorkerRequest, { kind: "around-id" }>,
  signal?: AbortSignal,
): Promise<ReadSessionMessagesAroundIdResult>;
export function readSessionHistoryPageInWorker(
  request: Extract<SessionHistoryWorkerRequest, { kind: "source-messages" }>,
  signal?: AbortSignal,
): Promise<ReadSessionMessagesResult>;
export function readSessionHistoryPageInWorker(
  request: Extract<SessionHistoryWorkerRequest, { kind: "transcript-binding" }>,
  signal?: AbortSignal,
): Promise<SessionHistoryTranscriptBinding | undefined>;
export function readSessionHistoryPageInWorker(
  request: Extract<SessionHistoryWorkerRequest, { kind: "message-by-id" }>,
  signal?: AbortSignal,
): Promise<ReadSessionMessageByIdResult>;
export function readSessionHistoryPageInWorker(
  request: Extract<SessionHistoryWorkerRequest, { kind: "message-count" }>,
  signal?: AbortSignal,
): Promise<number>;
export function readSessionHistoryPageInWorker(
  request: Extract<SessionHistoryWorkerRequest, { kind: "rpc" }>,
  signal?: AbortSignal,
): Promise<ChatHistoryPage>;
export function readSessionHistoryPageInWorker(
  request: Extract<SessionHistoryWorkerRequest, { kind: "http" }>,
  signal?: AbortSignal,
): Promise<SessionHistorySnapshot>;
export function readSessionHistoryPageInWorker(
  request: Extract<SessionHistoryWorkerRequest, { kind: "delta" }>,
  signal?: AbortSignal,
): Promise<AdmittedSessionHistoryDelta>;
export function readSessionHistoryPageInWorker(
  request: Extract<SessionHistoryWorkerRequest, { kind: "message-lookup" | "recent" }>,
  signal?: AbortSignal,
): Promise<unknown[]>;
export async function readSessionHistoryPageInWorker(
  request: SessionHistoryWorkerRequest,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const capturedRequest = captureHistoryRequest(request);
  const scope: SessionTranscriptReadScope =
    capturedRequest.kind === "rpc"
      ? {
          agentId: capturedRequest.params.sessionAgentId,
          sessionId: capturedRequest.params.sessionId,
          sessionEntry: capturedRequest.params.entry,
          sessionKey: capturedRequest.params.canonicalKey,
          storePath: capturedRequest.params.storePath,
        }
      : capturedRequest.params.target;
  const env = captureSessionTranscriptStorageEnvironment(scope.env ?? process.env);
  const bound = prepareSessionTranscriptReadTargetCore(scope);
  const capturedScope = {
    ...scope,
    agentId: bound.agentId,
    storePath: path.resolve(bound.storePath),
    env,
  };
  const stateContext = captureOpenClawStateWorkerContext({ env });
  const cfg = getRuntimeConfig();
  const receipt = resolveSessionTranscriptReadFence({
    agentId: normalizeAgentId(bound.agentId),
    sessionId: scope.sessionId,
  });
  const admission = receipt ? { ...receipt } : undefined;
  const lane = resolveSessionHistoryReadLane() === "maintenance" ? maintenanceLane : undefined;
  let inputBytes = JSON.stringify(capturedRequest).length * 2;
  // Retain caller admission across asynchronous target discovery as well as the page read.
  if (
    pendingHistoryReaders >= DEFAULT_WORKER_PENDING_TASKS ||
    pendingHistoryBytes + inputBytes > DEFAULT_WORKER_PENDING_BYTES
  ) {
    throw sessionHistoryAdmissionRefused(
      pendingHistoryReaders >= DEFAULT_WORKER_PENDING_TASKS
        ? `readers ${pendingHistoryReaders}/${DEFAULT_WORKER_PENDING_TASKS}`
        : `bytes ${pendingHistoryBytes}+${inputBytes}/${DEFAULT_WORKER_PENDING_BYTES}`,
    );
  }
  pendingHistoryReaders++;
  pendingHistoryBytes += inputBytes;
  try {
    const resolved = await prepareSqliteTranscriptReadScope(capturedScope, signal);
    signal?.throwIfAborted();
    stateContext.maintenanceScope?.assertAdmission();
    stateContext.admission.assertCurrent();
    // Key normalization needs no second store discovery after the physical target is prepared.
    const entryValidationKey = bound.entryValidationScope
      ? resolveSqliteScope({
          agentId: resolved.agentId,
          sessionKey: bound.entryValidationScope.sessionKey,
        }).sessionKey
      : undefined;
    const sessionKey = entryValidationKey ?? bound.sessionKey;
    const normalizedSessionKey = entryValidationKey ?? resolved.sessionKey;
    const databaseOptions = toDatabaseOptions(resolved);
    const currentSource = {
      agentId: databaseOptions.agentId,
      path: resolveOpenClawAgentSqlitePath(databaseOptions),
    };
    const preparedTarget = resolved;
    const acquired = await withSessionHistoryWorkerDatabase(
      databaseOptions,
      async (owner) => {
        // Only display-history projections resolve subagent lineage across stores.
        const sourceReads =
          capturedRequest.kind === "rpc" ||
          capturedRequest.kind === "http" ||
          capturedRequest.kind === "delta"
            ? await prepareGatewaySessionStoreReadSourcesAsync({
                cfg,
                currentSource,
                env,
                registryPath: stateContext.admission.databasePath,
              })
            : undefined;
        const primaryPath = sourceReads ? undefined : createOpenClawAgentDatabasePathMatcher();
        primaryPath?.(currentSource.path, currentSource.path);
        const assertStateCurrent = () => {
          signal?.throwIfAborted();
          stateContext.maintenanceScope?.assertAdmission();
          stateContext.admission.assertCurrent();
          sourceReads?.assertSourceCurrent();
          if (primaryPath && !primaryPath.isCurrent()) {
            throw new Error(
              "Session store changed while preparing its metadata. Retry the request.",
            );
          }
        };
        assertStateCurrent();
        const target: Omit<PreparedSessionHistoryReadTarget, "database"> = {
          transcript: {
            agentId: preparedTarget.agentId,
            sessionId: preparedTarget.sessionId,
            ...(normalizedSessionKey ? { sessionKey: normalizedSessionKey } : {}),
            storePath: capturedScope.storePath,
            sessionFile: sessionKey ?? preparedTarget.sessionId,
          },
          stateDatabase: {
            path: stateContext.admission.databasePath,
            environment: stateContext.environment,
          },
          ...(sourceReads?.request
            ? { sourceDiscovery: sourceReads.request }
            : { sourceDatabases: {} }),
          ...(entryValidationKey ? { entryValidationKey } : {}),
        };
        const input: SessionTranscriptHistoryWorkerInput = {
          kind: "history-page",
          database: currentSource,
          request: capturedRequest,
          target,
          ...(admission ? { admission } : {}),
        };
        const key = JSON.stringify(input);
        const metadataInput: SessionColdMetadataWorkerInput = {
          kind: "cold-metadata",
          database: currentSource,
          sessionId: preparedTarget.sessionId,
          env,
        };
        const metadataKey = JSON.stringify(metadataInput);
        const additionalBytes = (key.length + metadataKey.length) * 2 - inputBytes;
        if (pendingHistoryBytes + additionalBytes > DEFAULT_WORKER_PENDING_BYTES) {
          throw sessionHistoryAdmissionRefused(
            `cold metadata bytes ${pendingHistoryBytes}+${additionalBytes}/${DEFAULT_WORKER_PENDING_BYTES}`,
          );
        }
        pendingHistoryBytes += additionalBytes;
        inputBytes += additionalBytes;
        const assertCurrent = () => {
          owner.assertCurrent();
          assertStateCurrent();
        };
        let result: SessionHistoryWorkerResult;
        const readOnly =
          capturedRequest.kind === "artifacts"
            ? capturedRequest.params.query.kind === "image-page"
            : capturedRequest.kind === "message-page" ||
                capturedRequest.kind === "around-id" ||
                capturedRequest.kind === "source-messages" ||
                capturedRequest.kind === "recent-page"
              ? capturedRequest.params.options.readOnly
              : false;
        let retriedProjection = false;
        const readPage = () =>
          readQueuedHistory(input, `${owner.generation}:${key}`, owner, signal);
        try {
          result = await readRestoredSessionTranscript(
            capturedScope,
            async () => {
              assertCurrent();
              let page: ForegroundHistoryResult;
              try {
                page = await readPage();
              } catch (error) {
                if (
                  readOnly ||
                  retriedProjection ||
                  !isSessionTranscriptProjectionUnavailableError(error) ||
                  error.reason !== "rebuilding"
                ) {
                  throw error;
                }
                assertCurrent();
                retriedProjection = true;
                startSessionTranscriptIndexReconcile({
                  ...databaseOptions,
                  preferredSessionId: preparedTarget.sessionId,
                });
                const deadline = new AbortController();
                const timer = setTimeout(() => deadline.abort(error), 3_000);
                timer.unref();
                try {
                  await waitForSessionTranscriptProjection(
                    capturedScope,
                    signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal,
                  );
                } catch (waitError) {
                  assertCurrent();
                  if (
                    waitError === error ||
                    (waitError instanceof Error &&
                      waitError.name === "AbortError" &&
                      waitError.cause === error)
                  ) {
                    throw error;
                  }
                  throw waitError;
                } finally {
                  clearTimeout(timer);
                }
                assertCurrent();
                page = await readPage();
              }
              if (page.kind === "cold-metadata") {
                throw new Error("Session history worker returned cold metadata instead of history");
              }
              return page;
            },
            {
              readOnly,
              assertCurrent,
              coldRead: {
                target: preparedTarget,
                readMetadata: async (phase) => {
                  assertCurrent();
                  const metadata =
                    phase === "initial"
                      ? await readQueuedHistory(
                          metadataInput,
                          `${owner.generation}:${metadataKey}`,
                          owner,
                          signal,
                        )
                      : await owner.readColdMetadata({ sessionId: metadataInput.sessionId, env });
                  assertCurrent();
                  if (metadata.kind !== "cold-metadata") {
                    throw new Error(
                      "Session history worker returned history instead of cold metadata",
                    );
                  }
                  return metadata.archive;
                },
              },
            },
          );
        } catch (error) {
          if (
            error instanceof SessionHistoryDeltaPreparationError &&
            capturedRequest.kind === "delta"
          ) {
            // Failed execution/retirement has joined. Recover inside the retained
            // scope so primary revocation and release failures still refuse it.
            owner.assertCurrent();
            result = { kind: "delta", ...error.partial };
          } else {
            throw error;
          }
        }
        await sourceReads?.revalidate(() => {
          owner.assertCurrent();
          assertStateCurrent();
        });
        return {
          result,
          assertCurrent: () => {
            owner.assertCurrent();
            assertStateCurrent();
            sourceReads?.assertCurrent();
          },
        };
      },
      lane,
    );
    const assertCurrent = () => acquired.assertCurrent();
    assertCurrent();
    const result = acquired.result;
    if (result.kind !== capturedRequest.kind) {
      throw new Error("Session history worker returned the wrong page type");
    }
    if (result.kind === "transcript-binding") {
      return result.binding;
    }
    if ("result" in result) {
      return result.result;
    }
    if (result.kind === "delta") {
      const delta: AdmittedSessionHistoryDelta = { ...result, assertCurrent };
      return delta;
    }
    return result.kind === "rpc"
      ? result.page
      : result.kind === "http"
        ? result.snapshot
        : result.kind === "message-count"
          ? result.count
          : result.messages;
  } finally {
    pendingHistoryReaders--;
    pendingHistoryBytes -= inputBytes;
  }
}
