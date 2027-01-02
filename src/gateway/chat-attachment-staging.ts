import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { deleteMediaBuffer, saveMediaStream, type SavedMedia } from "../media/store.js";
import { isIncognitoSessionKey, resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "../state/openclaw-state-worker-store.js";
import type { DomainScope } from "../state/openclaw-state-worker-store.types.js";
import {
  beginStagingInStore,
  claimStagingInStore,
  createMemoryChatAttachmentStagingStore,
  markStagingReadyInStore,
  readStagingStatusInStore,
  removeStagingInStore,
  sweepStagingInStore,
  type ChatAttachmentStagingReadyPatch,
  type ChatAttachmentStagingRow,
  type ChatAttachmentStagingStatus,
  type ChatAttachmentStagingTarget,
} from "./chat-attachment-staging.kernel.js";
import { sendGatewayAuthFailure, sendJson } from "./http-common.js";
import { selectGatewayHttpAuthorization } from "./http-header-value.js";
import { rejectDisabledGatewayUpload } from "./http-upload-policy.js";
import type { GatewayClient } from "./server-methods/client-types.js";

/** A staged file nobody touched for this long is swept with its bytes. */
export const CHAT_ATTACHMENT_STAGING_UNUSED_MS = 24 * 60 * 60_000;
/** A swept or claimed record is kept this long so a status check can say why it is gone. */
const TOMBSTONE_RETENTION_MS = 7 * CHAT_ATTACHMENT_STAGING_UNUSED_MS;
/** An upload ticket is good for one PUT, and only for this long after begin. */
const TICKET_TTL_MS = 5 * 60_000;
const MAX_IDS = 64;

type Row = ChatAttachmentStagingRow;
type Target = ChatAttachmentStagingTarget;
type ClaimInput = { target: Target & { idempotencyKey: string }; id: string; now: number };
type SweepInput = { now: number; unusedMs: number; tombstoneMs: number };

/**
 * Two backends with one shape and one set of rules (chat-attachment-staging.kernel.ts). Durable
 * sessions index staged files in shared state through the shared-state worker and keep the bytes
 * in the durable media store, so a reload or a Gateway restart finds them. Incognito sessions
 * keep both in memory only: no state row and no durable bytes.
 */
type Backend = {
  durable: boolean;
  begin(input: { row: Row; capBytes: number }): Promise<boolean>;
  status(input: {
    target: Target;
    ids: readonly string[];
    now: number;
  }): Promise<Record<string, ChatAttachmentStagingStatus>>;
  remove(input: { target: Target; ids: readonly string[] }): Promise<Row[]>;
  get(id: string): Promise<Row | undefined>;
  markReady(input: { id: string; patch: ChatAttachmentStagingReadyPatch }): Promise<boolean>;
  claim(input: ClaimInput): Promise<Row | undefined>;
  sweep(input: SweepInput): Promise<Row[]>;
};

const memoryStore = createMemoryChatAttachmentStagingStore();
const memory: Backend = {
  durable: false,
  begin: async (input) => beginStagingInStore(memoryStore, input),
  status: async (input) => readStagingStatusInStore(memoryStore, input),
  remove: async (input) => removeStagingInStore(memoryStore, input),
  get: async (id) => memoryStore.get(id),
  markReady: async (input) => markStagingReadyInStore(memoryStore, input),
  claim: async (input) => claimStagingInStore(memoryStore, input),
  sweep: async (input) => sweepStagingInStore(memoryStore, input),
};

/** Only begin may create the state database; without one, every other step finds nothing. */
const inExistingState = <T>(operation: (scope: DomainScope) => Promise<T>) =>
  runOpenClawStateWorkerOperation(captureOpenClawStateWorkerContext(), operation, {
    existingOnly: true,
  });
const durable: Backend = {
  durable: true,
  begin: (input) =>
    runOpenClawStateWorkerOperation(captureOpenClawStateWorkerContext(), (scope) =>
      scope.execute({ type: "chatAttachmentStaging.begin", input }),
    ),
  status: async (input) =>
    (await inExistingState((scope) =>
      scope.execute({ type: "chatAttachmentStaging.status", input }),
    )) ?? Object.fromEntries(input.ids.map((id) => [id, "missing" as const])),
  remove: async (input) =>
    (await inExistingState((scope) =>
      scope.execute({ type: "chatAttachmentStaging.remove", input }),
    )) ?? [],
  get: (id) =>
    inExistingState((scope) => scope.execute({ type: "chatAttachmentStaging.get", input: { id } })),
  markReady: async (input) =>
    (await inExistingState((scope) =>
      scope.execute({ type: "chatAttachmentStaging.markReady", input }),
    )) ?? false,
  claim: (input) =>
    inExistingState((scope) => scope.execute({ type: "chatAttachmentStaging.claim", input })),
  sweep: async (input) =>
    (await inExistingState((scope) =>
      scope.execute({ type: "chatAttachmentStaging.sweep", input }),
    )) ?? [],
};

const backendFor = (sessionKey: string) => (isIncognitoSessionKey(sessionKey) ? memory : durable);
/** Incognito ids carry a prefix so a lookup by id alone reaches the right backend. */
const backendForId = (id: string) => (id.startsWith("m-") ? memory : durable);
/** A request's ids, at most MAX_IDS, split by the backend that holds each one. */
const idsByBackend = (ids: readonly string[]) => {
  const limited = ids.slice(0, MAX_IDS);
  return ([memory, durable] as const)
    .map((backend) => ({ backend, ids: limited.filter((id) => backendForId(id) === backend) }))
    .filter((group) => group.ids.length > 0);
};

type Ticket = { id: string; expiresAt: number; busy: boolean; videoOnly: boolean };
const tickets = new Map<string, Ticket>();

/** A begin whose bytes never landed holds room under the cap; drop it once no PUT can finish it. */
const dropUnfinished = async (id: string) => {
  const backend = backendForId(id);
  const row = await backend.get(id);
  if (row?.state === "uploading") {
    await backend.remove({
      target: { owner: row.owner, agentId: row.agent_id, sessionKey: row.session_key },
      ids: [id],
    });
  }
};

/**
 * The staging owner is the authenticated principal: a user profile on a multi-user Gateway,
 * otherwise the Gateway's operator. Never the connection, because a reload opens a new one.
 */
export function resolveChatAttachmentStagingOwner(client: GatewayClient | null | undefined) {
  const profileId = client?.authenticatedUserProfile?.profileId;
  return profileId ? `profile:${profileId}` : "operator";
}

export function resolveChatAttachmentStagingTarget(
  client: GatewayClient | null | undefined,
  params: { sessionKey: string; agentId?: string },
): Target {
  return {
    owner: resolveChatAttachmentStagingOwner(client),
    agentId: params.agentId ?? resolveAgentIdFromSessionKey(params.sessionKey),
    sessionKey: params.sessionKey,
  };
}

const discardBytes = async (row: Pick<Row, "media_id">) => {
  if (row.media_id) {
    await deleteMediaBuffer(row.media_id, "inbound").catch(() => undefined);
  }
};

/** Reserve room for one file. The target is bound here, before the first byte is written. */
export async function beginChatAttachmentStaging(
  target: Target,
  file: { size: number; contentType: string; fileName: string },
  limits: { maxFileBytes: number; capBytes: number },
  reservation: { boundTo?: string; videoOnly?: boolean } = {},
) {
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > limits.maxFileBytes) {
    throw new Error("This file is larger than the Gateway accepts for one attachment.");
  }
  const backend = backendFor(target.sessionKey);
  const now = Date.now();
  const id = (backend === memory ? "m-" : "") + randomUUID();
  const reserved = await backend.begin({
    row: {
      staged_id: id,
      owner: target.owner,
      agent_id: target.agentId,
      session_key: target.sessionKey,
      size_bytes: file.size,
      content_type: file.contentType,
      file_name: file.fileName,
      state: "uploading",
      media_id: null,
      media_path: null,
      claimed_by: reservation.boundTo ?? null,
      created_at_ms: now,
      touched_at_ms: now,
    },
    capBytes: limits.capBytes,
  });
  if (!reserved) {
    throw new Error(
      "The attachment staging limit is full. Send or remove staged attachments, then try again.",
    );
  }
  const ticket = randomBytes(32).toString("base64url");
  tickets.set(ticket, {
    id,
    expiresAt: now + TICKET_TTL_MS,
    busy: false,
    videoOnly: reservation.videoOnly === true,
  });
  return { id, ticket };
}

/** Where one begin's upload stands, so a retried chat.videoUpload reserve can pick it up. */
export async function readChatAttachmentStagingUpload(id: string, ticket: string) {
  const row = await backendForId(id).get(id);
  if (row?.state === "ready" || row?.state === "claimed") {
    return row.state;
  }
  const entry = tickets.get(ticket);
  if (row?.state !== "uploading" || entry?.id !== id || entry.expiresAt < Date.now()) {
    return "gone" as const;
  }
  return entry.busy ? ("busy" as const) : ("open" as const);
}

/** Read each id's state and refresh last-touched on the live ones; a draft does this on open. */
export async function readChatAttachmentStagingStatus(target: Target, ids: readonly string[]) {
  const now = Date.now();
  const result: Record<string, ChatAttachmentStagingStatus> = {};
  for (const group of idsByBackend(ids)) {
    Object.assign(result, await group.backend.status({ target, ids: group.ids, now }));
  }
  return result;
}

/** Removing an attachment from the composer deletes its record and its bytes at once. */
export async function deleteChatAttachmentStaging(target: Target, ids: readonly string[]) {
  for (const group of idsByBackend(ids)) {
    for (const row of await group.backend.remove({ target, ids: group.ids })) {
      for (const [ticket, entry] of tickets) {
        if (entry.id === row.staged_id) {
          tickets.delete(ticket);
        }
      }
      // A claimed file belongs to its message now; only the record goes.
      if (row.state !== "claimed") {
        await discardBytes(row);
      }
    }
  }
}

/** The one-use ticket can PUT bytes for its staged id, never read or claim them. */
export async function receiveChatAttachmentStaging(req: IncomingMessage, res: ServerResponse) {
  res.setHeader("Cache-Control", "no-store");
  const selected = selectGatewayHttpAuthorization(req);
  if (!selected.ok) {
    sendGatewayAuthFailure(res, selected);
    return true;
  }
  const ticket =
    selected.token && /^[A-Za-z0-9_-]{43}$/.test(selected.token) ? selected.token : undefined;
  const entry = ticket ? tickets.get(ticket) : undefined;
  const backend = entry ? backendForId(entry.id) : undefined;
  const row = entry && backend ? await backend.get(entry.id) : undefined;
  if (
    req.method !== "PUT" ||
    !ticket ||
    !entry ||
    !backend ||
    !row ||
    entry.busy ||
    entry.expiresAt < Date.now() ||
    row.state !== "uploading"
  ) {
    sendJson(res, 404, { error: "Upload unavailable." });
    return true;
  }
  if (rejectDisabledGatewayUpload(res, true)) {
    tickets.delete(ticket);
    await dropUnfinished(entry.id);
    return true;
  }
  if (Number(req.headers["content-length"]) !== row.size_bytes) {
    tickets.delete(ticket);
    await dropUnfinished(entry.id);
    sendJson(res, 400, { error: "Attachment size changed." });
    return true;
  }
  entry.busy = true;
  let saved: SavedMedia | undefined;
  try {
    saved = await saveMediaStream(
      req,
      row.content_type || undefined,
      "inbound",
      row.size_bytes,
      row.file_name || undefined,
      undefined,
      {
        durable: backend.durable,
        assertCommitAllowed() {
          if (!tickets.has(ticket)) {
            throw new Error("Upload expired.");
          }
        },
      },
    );
    if (
      !tickets.has(ticket) ||
      saved.size !== row.size_bytes ||
      (entry.videoOnly && !saved.contentType?.startsWith("video/"))
    ) {
      throw new Error("Incomplete or unsupported attachment.");
    }
    const ready = await backend.markReady({
      id: entry.id,
      patch: {
        media_id: saved.id,
        media_path: saved.path,
        content_type: saved.contentType ?? row.content_type,
        touched_at_ms: Date.now(),
      },
    });
    if (!ready) {
      throw new Error("Staged attachment was removed.");
    }
    tickets.delete(ticket);
    res.writeHead(204);
    res.end();
  } catch {
    tickets.delete(ticket);
    await dropUnfinished(entry.id).catch(() => undefined);
    if (saved) {
      await deleteMediaBuffer(saved.id, "inbound").catch(() => undefined);
    }
    if (!res.destroyed) {
      sendJson(res, 400, { error: "Attachment upload did not finish. Try again." });
    }
  }
  return true;
}

/**
 * Called only after the normal chat send has been admitted; custody moves to that turn. A resend
 * of the same message finds its file already claimed under its own idempotencyKey and gets the
 * same media back, so a reload mid-send never fails on a file it already delivered.
 */
export async function claimChatAttachmentStaging(
  target: Target & { idempotencyKey: string },
  id: string,
): Promise<SavedMedia & { contentType: string; fileName: string }> {
  const row = await backendForId(id).claim({ target, id, now: Date.now() });
  if (!row?.media_id || !row.media_path) {
    throw new Error("This attachment is no longer available for this message. Attach it again.");
  }
  return {
    id: row.media_id,
    path: row.media_path,
    size: row.size_bytes,
    contentType: row.content_type,
    fileName: row.file_name,
  };
}

/** Maintenance: expire files unused for 24 hours, delete their bytes, and drop old records. */
export async function sweepChatAttachmentStaging(now = Date.now()) {
  for (const [ticket, entry] of tickets) {
    if (entry.expiresAt < now && !entry.busy) {
      tickets.delete(ticket);
      await dropUnfinished(entry.id);
    }
  }
  let expired = 0;
  for (const backend of [durable, memory]) {
    const rows = await backend.sweep({
      now,
      unusedMs: CHAT_ATTACHMENT_STAGING_UNUSED_MS,
      tombstoneMs: TOMBSTONE_RETENTION_MS,
    });
    for (const row of rows) {
      expired += 1;
      await discardBytes(row);
    }
  }
  return { expired };
}
