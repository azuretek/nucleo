// Staging lifecycle rules, written once over a primitive store. The durable store runs these
// inside the shared-state worker's write transaction; incognito sessions run them in memory.

export type ChatAttachmentStagingState = "uploading" | "ready" | "claimed" | "expired";
export type ChatAttachmentStagingStatus = "ready" | "uploading" | "expired" | "missing";
export type ChatAttachmentStagingRow = {
  staged_id: string;
  owner: string;
  agent_id: string;
  session_key: string;
  size_bytes: number;
  content_type: string;
  file_name: string;
  state: ChatAttachmentStagingState;
  media_id: string | null;
  media_path: string | null;
  /** The message that holds this file: set at claim, or at begin for a file reserved for one. */
  claimed_by: string | null;
  created_at_ms: number;
  touched_at_ms: number;
};
export type ChatAttachmentStagingTarget = { owner: string; agentId: string; sessionKey: string };
export type ChatAttachmentStagingReadyPatch = Pick<
  ChatAttachmentStagingRow,
  "media_id" | "media_path" | "content_type" | "touched_at_ms"
>;

/** The primitive operations each backend provides; every rule above them lives in this file. */
export type ChatAttachmentStagingStore = {
  insert(row: ChatAttachmentStagingRow): void;
  get(id: string): ChatAttachmentStagingRow | undefined;
  update(
    id: string,
    from: readonly ChatAttachmentStagingState[],
    patch: Partial<ChatAttachmentStagingRow>,
  ): boolean;
  remove(id: string): void;
  reservedBytes(owner: string): number;
  stale(cutoff: number): ChatAttachmentStagingRow[];
  retired(cutoff: number): string[];
};

const LIVE: readonly ChatAttachmentStagingState[] = ["uploading", "ready"];
const GONE: readonly ChatAttachmentStagingState[] = ["claimed", "expired"];

function ownsStagedRow(
  row: ChatAttachmentStagingRow | undefined,
  target: ChatAttachmentStagingTarget,
): row is ChatAttachmentStagingRow {
  return (
    row !== undefined &&
    row.owner === target.owner &&
    row.agent_id === target.agentId &&
    row.session_key === target.sessionKey
  );
}

/** The cap check and the insert share one transaction, so two begins cannot both fit. */
export function beginStagingInStore(
  store: ChatAttachmentStagingStore,
  input: { row: ChatAttachmentStagingRow; capBytes: number },
): boolean {
  if (store.reservedBytes(input.row.owner) + input.row.size_bytes > input.capBytes) {
    return false;
  }
  store.insert(input.row);
  return true;
}

/** Read each id's state and refresh last-touched on the live ones. */
export function readStagingStatusInStore(
  store: ChatAttachmentStagingStore,
  input: { target: ChatAttachmentStagingTarget; ids: readonly string[]; now: number },
): Record<string, ChatAttachmentStagingStatus> {
  const result: Record<string, ChatAttachmentStagingStatus> = {};
  for (const id of input.ids) {
    const row = store.get(id);
    if (!ownsStagedRow(row, input.target) || row.state === "claimed") {
      result[id] = "missing";
    } else if (row.state === "expired") {
      result[id] = "expired";
    } else {
      store.update(id, [row.state], { touched_at_ms: input.now });
      result[id] = row.state;
    }
  }
  return result;
}

/** Remove the target's records and return them, so the caller can drop tickets and bytes. */
export function removeStagingInStore(
  store: ChatAttachmentStagingStore,
  input: { target: ChatAttachmentStagingTarget; ids: readonly string[] },
): ChatAttachmentStagingRow[] {
  const removed: ChatAttachmentStagingRow[] = [];
  for (const id of input.ids) {
    const row = store.get(id);
    if (ownsStagedRow(row, input.target)) {
      store.remove(id);
      removed.push(row);
    }
  }
  return removed;
}

export function markStagingReadyInStore(
  store: ChatAttachmentStagingStore,
  input: { id: string; patch: ChatAttachmentStagingReadyPatch },
): boolean {
  return store.update(input.id, ["uploading"], { ...input.patch, state: "ready" });
}

/**
 * Move custody to the admitted message. A resend under the same idempotencyKey finds the file
 * already claimed by that message and gets the same record back.
 */
export function claimStagingInStore(
  store: ChatAttachmentStagingStore,
  input: {
    target: ChatAttachmentStagingTarget & { idempotencyKey: string };
    id: string;
    now: number;
  },
): ChatAttachmentStagingRow | undefined {
  const row = store.get(input.id);
  if (!ownsStagedRow(row, input.target) || !row.media_id || !row.media_path) {
    return undefined;
  }
  if (row.state === "claimed" && row.claimed_by === input.target.idempotencyKey) {
    return row;
  }
  // A file reserved for one message (chat.videoUpload) is bound at begin; no other message takes it.
  if (row.claimed_by !== null && row.claimed_by !== input.target.idempotencyKey) {
    return undefined;
  }
  const claimed = store.update(input.id, ["ready"], {
    state: "claimed",
    claimed_by: input.target.idempotencyKey,
    touched_at_ms: input.now,
  });
  return claimed ? row : undefined;
}

/** Expire files unused past the cutoff and drop old tombstones; returns what expired. */
export function sweepStagingInStore(
  store: ChatAttachmentStagingStore,
  input: { now: number; unusedMs: number; tombstoneMs: number },
): ChatAttachmentStagingRow[] {
  const expired: ChatAttachmentStagingRow[] = [];
  for (const row of store.stale(input.now - input.unusedMs)) {
    if (store.update(row.staged_id, [row.state], { state: "expired", touched_at_ms: input.now })) {
      expired.push(row);
    }
  }
  for (const id of store.retired(input.now - input.tombstoneMs)) {
    store.remove(id);
  }
  return expired;
}

/** Incognito staging: no state row and no durable bytes, gone with the process. */
export function createMemoryChatAttachmentStagingStore(): ChatAttachmentStagingStore {
  const rows = new Map<string, ChatAttachmentStagingRow>();
  const inStates = (states: readonly ChatAttachmentStagingState[]) =>
    [...rows.values()].filter((row) => states.includes(row.state));
  return {
    insert: (row) => void rows.set(row.staged_id, { ...row }),
    get: (id) => {
      const row = rows.get(id);
      return row ? { ...row } : undefined;
    },
    update(id, from, patch) {
      const row = rows.get(id);
      if (!row || !from.includes(row.state)) {
        return false;
      }
      rows.set(id, { ...row, ...patch });
      return true;
    },
    remove: (id) => void rows.delete(id),
    reservedBytes: (owner) =>
      inStates(LIVE)
        .filter((row) => row.owner === owner)
        .reduce((total, row) => total + row.size_bytes, 0),
    stale: (cutoff) => inStates(LIVE).filter((row) => row.touched_at_ms < cutoff),
    retired: (cutoff) =>
      inStates(GONE)
        .filter((row) => row.touched_at_ms < cutoff)
        .map((row) => row.staged_id),
  };
}
