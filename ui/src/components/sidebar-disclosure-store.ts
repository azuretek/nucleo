import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { USER_PREFS_VALUE_BYTES } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.ts";
import type {
  UsersPrefsGetResult,
  UsersPrefsSetResult,
} from "../../../packages/gateway-protocol/src/schema/users.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { invalidateUserPreferences } from "../app/user-prefs-cache.ts";
import { getSafeLocalStorage } from "../local-storage.ts";

/**
 * The person's open and closed sidebar disclosures, kept in their profile preferences so
 * they follow the profile to every device, with a local copy the sidebar renders from first.
 *
 * Only opaque ids and booleans are stored: an id is a kind letter, a short tag of the agent
 * and a hash of the session key or section id, so no title, group name or key text leaves
 * the device. The map holds at most SIDEBAR_DISCLOSURE_ENTRY_CAP entries, oldest choice first.
 */
export const SIDEBAR_DISCLOSURE_PREFERENCE_KEY = "ui.sidebar.disclosure.v1";
export const SIDEBAR_DISCLOSURE_ENTRY_CAP = 120;
export const SIDEBAR_DISCLOSURE_WRITE_DELAY_MS = 500;
const LOCAL_KEY_PREFIX = "openclaw:sidebar:disclosure:v1:";
// Room under the per-value limit for the wrapper and a margin.
const VALUE_BYTE_BUDGET = USER_PREFS_VALUE_BYTES - 256;
const WRITE_ATTEMPTS = 3;

const KIND_LETTERS = {
  /** A parent conversation's child list (the "N >" expander). */
  children: "c",
  /** A session section header (Pinned, Coding, a group, a project, a catalog). */
  section: "s",
  /** One automation's result group header. */
  automation: "a",
  /** The "Earlier" results inside an automation's result group. */
  earlier: "e",
  /** A group of the Automations sidebar list (Needs attention, Unread, Active, Paused, History). */
  list: "l",
} as const;

export type SidebarDisclosureKind = keyof typeof KIND_LETTERS;
const ID_PATTERN = /^[csael][0-9a-z_]{3}[0-9a-z]{11}$/;

function hash53(text: string, seed: number): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

function agentTag(agentId: string | null | undefined): string {
  return agentId ? (hash53(agentId, 7) % 46656).toString(36).padStart(3, "0") : "___";
}

/** The opaque stored id of one disclosure; the key itself is never stored. */
export function sidebarDisclosureId(
  kind: SidebarDisclosureKind,
  key: string,
  agentId?: string | null,
): string {
  return KIND_LETTERS[kind] + agentTag(agentId) + hash53(key, 1).toString(36).padStart(11, "0");
}

type DisclosureMap = Map<string, boolean>;

/** Reads a stored value, dropping anything that is not an id with a boolean. */
export function parseSidebarDisclosure(value: unknown): DisclosureMap {
  const record = asOptionalRecord(value);
  const open = record?.v === 1 ? asOptionalRecord(record.open) : undefined;
  const map: DisclosureMap = new Map();
  if (open) {
    for (const [id, state] of Object.entries(open)) {
      if (ID_PATTERN.test(id) && typeof state === "boolean") {
        map.set(id, state);
      }
    }
  }
  return map;
}

/** Keeps the newest entries within the entry cap and the profile's per-value byte limit. */
function bound(map: DisclosureMap): DisclosureMap {
  const entries = [...map].slice(-SIDEBAR_DISCLOSURE_ENTRY_CAP);
  while (entries.length && JSON.stringify(serialize(new Map(entries))).length > VALUE_BYTE_BUDGET) {
    entries.shift();
  }
  return new Map(entries);
}

function serialize(map: DisclosureMap): { v: 1; open: Record<string, boolean> } {
  return { v: 1, open: Object.fromEntries(map) };
}

/** Choices made here and not yet acknowledged by the profile; null removes an entry. */
type Pending = Map<string, boolean | null>;

function applyPending(base: DisclosureMap, pending: Pending): DisclosureMap {
  const next = new Map(base);
  for (const [id, state] of pending) {
    next.delete(id);
    if (state !== null) {
      next.set(id, state);
    }
  }
  return bound(next);
}

type LocalCopy = { profileId: string | null; open: DisclosureMap; pending: Pending };

function localKey(scope: string): string {
  return LOCAL_KEY_PREFIX + hash53(scope, 3).toString(36);
}

function readLocal(storage: Storage | null, scope: string): LocalCopy {
  const empty: LocalCopy = { profileId: null, open: new Map(), pending: new Map() };
  try {
    const raw = storage?.getItem(localKey(scope));
    if (!raw) {
      return empty;
    }
    const parsed = asOptionalRecord(JSON.parse(raw));
    if (!parsed) {
      return empty;
    }
    const pending: Pending = new Map();
    const stored = asOptionalRecord(parsed.pending);
    if (stored) {
      for (const [id, state] of Object.entries(stored)) {
        if (ID_PATTERN.test(id) && (typeof state === "boolean" || state === null)) {
          pending.set(id, state);
        }
      }
    }
    return {
      profileId: typeof parsed.profileId === "string" ? parsed.profileId : null,
      open: parseSidebarDisclosure({ v: 1, open: parsed.open }),
      pending,
    };
  } catch {
    return empty;
  }
}

export type SidebarDisclosureConnection = {
  /** The Gateway URL; the local copy is kept per Gateway. */
  scope: string;
  /** The connected client, or null while there is no connection. */
  client: GatewayBrowserClient | null;
  /** The signed-in person's profile; null on a connection without one. */
  profileId: string | null;
  /** Whether this connection may write preferences. */
  writable: boolean;
  /**
   * Whether the connected Gateway offers profile preferences: false keeps today's behaviour,
   * nothing saved or applied; null while not connected, when the local copy still applies.
   */
  supported?: boolean | null;
  subscribeEvents?: (listener: (event: { event: string; payload?: unknown }) => void) => () => void;
  /** Runs the profile read when the connection allows it, after the first screen. */
  schedule?: (key: object, task: () => Promise<unknown>) => void;
};

export type SidebarDisclosureOptions = {
  onChange: () => void;
  storage?: () => Storage | null;
  writeDelayMs?: number;
};

export class SidebarDisclosureStore {
  /** Bumped whenever a stored state changes, here or from the profile. */
  revision = 0;
  #scope: string | null = null;
  #local: LocalCopy = { profileId: null, open: new Map(), pending: new Map() };
  /** The profile's value as last read or written, the base of the next compare-and-set. */
  #remote: { raw: unknown; map: DisclosureMap } | null = null;
  #mode: "local" | "profile" = "local";
  #disabled = false;
  #connection: SidebarDisclosureConnection | null = null;
  #generation = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #writing: Promise<void> | null = null;
  #stopEvents: (() => void) | null = null;
  readonly #listeners = new Set<() => void>();
  readonly #storage: () => Storage | null;
  readonly #writeDelayMs: number;

  constructor(private readonly options: SidebarDisclosureOptions) {
    this.#storage = options.storage ?? getSafeLocalStorage;
    this.#writeDelayMs = options.writeDelayMs ?? SIDEBAR_DISCLOSURE_WRITE_DELAY_MS;
  }

  /** Calls the listener after every change of a stored state; returns its removal. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** "profile" once the profile value is read; "local" otherwise. */
  get mode(): "local" | "profile" {
    return this.#mode;
  }

  get pendingCount(): number {
    return this.#local.pending.size;
  }

  /** The saved state, or undefined when this disclosure was never toggled. */
  get(kind: SidebarDisclosureKind, key: string, agentId?: string | null): boolean | undefined {
    return this.#disabled
      ? undefined
      : this.#local.open.get(sidebarDisclosureId(kind, key, agentId));
  }

  set(kind: SidebarDisclosureKind, key: string, open: boolean, agentId?: string | null): void {
    if (this.#disabled) {
      return;
    }
    const id = sidebarDisclosureId(kind, key, agentId);
    const before = this.#local.open.get(id);
    // A choice moves to the newest end, so the cap evicts the oldest choices first.
    const next = new Map(this.#local.open);
    next.delete(id);
    next.set(id, open);
    const bounded = bound(next);
    for (const evicted of this.#local.open.keys()) {
      if (!bounded.has(evicted)) {
        this.#local.pending.set(evicted, null);
      }
    }
    this.#local.pending.delete(id);
    this.#local.pending.set(id, open);
    this.#local.open = bounded;
    this.#commit(before !== open);
  }

  /**
   * Removes this agent's entries of the given kinds whose key is not live. Call it only
   * with a complete list, since a missing key is read as a session or group that is gone.
   */
  prune(
    kinds: readonly SidebarDisclosureKind[],
    agentId: string | null,
    liveKeys: Iterable<string>,
  ): number {
    if (this.#disabled) {
      return 0;
    }
    const live = new Set<string>();
    for (const key of liveKeys) {
      for (const kind of kinds) {
        live.add(sidebarDisclosureId(kind, key, agentId));
      }
    }
    const letters = new Set<string>(kinds.map((kind) => KIND_LETTERS[kind]));
    const tag = agentTag(agentId);
    let removed = 0;
    // Deleting the entry being visited is safe while iterating a Map.
    for (const id of this.#local.open.keys()) {
      if (letters.has(id.charAt(0)) && id.slice(1, 4) === tag && !live.has(id)) {
        this.#local.open.delete(id);
        this.#local.pending.set(id, null);
        removed++;
      }
    }
    if (removed) {
      this.#commit(true);
    }
    return removed;
  }

  /** Follows the current connection; cheap to call on every render. */
  synchronize(connection: SidebarDisclosureConnection): void {
    if (connection.scope !== this.#scope) {
      this.#scope = connection.scope;
      this.#local = readLocal(this.#storage(), connection.scope);
      this.#remote = null;
      this.#mode = "local";
      this.#changed();
    }
    const disabled = connection.supported === false;
    if (disabled !== this.#disabled) {
      this.#disabled = disabled;
      this.#changed();
    }
    const previous = this.#connection;
    if (
      previous &&
      previous.client === connection.client &&
      previous.profileId === connection.profileId &&
      previous.writable === connection.writable
    ) {
      this.#connection = connection;
      return;
    }
    this.#connection = connection;
    this.#generation++;
    this.#stopEvents?.();
    this.#stopEvents = null;
    this.#remote = null;
    this.#mode = "local";
    const { client, profileId } = connection;
    if (!client || !profileId) {
      // No durable profile: the choices stay on this device.
      return;
    }
    if (this.#local.profileId === null) {
      // Choices made before this device knew a profile become that profile's, and are sent.
      this.#local.profileId = profileId;
      this.#saveLocal();
    } else if (this.#local.profileId !== profileId) {
      // Another person's copy never shows for this one; theirs loads from the profile.
      this.#local = { profileId, open: new Map(), pending: new Map() };
      this.#saveLocal();
      this.#changed();
    }
    const generation = this.#generation;
    this.#stopEvents =
      connection.subscribeEvents?.((event) => {
        const keys = asOptionalRecord(event.payload)?.keys;
        if (
          event.event === "users.prefs.changed" &&
          Array.isArray(keys) &&
          keys.includes(SIDEBAR_DISCLOSURE_PREFERENCE_KEY) &&
          generation === this.#generation
        ) {
          void this.#load(generation);
        }
      }) ?? null;
    const read = () => this.#load(generation);
    if (connection.schedule) {
      // A fresh key per connection, so a read queued for an earlier one never stands in for it.
      connection.schedule({ generation }, read);
    } else {
      void read();
    }
  }

  /** Sends pending choices now instead of after the write delay. */
  flush(): Promise<void> {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (this.#writing) {
      return this.#writing.then(() => this.flush());
    }
    if (this.#mode !== "profile" || !this.#local.pending.size || !this.#connection?.writable) {
      return Promise.resolve();
    }
    const writing = this.#write(this.#generation).finally(() => {
      if (this.#writing === writing) {
        this.#writing = null;
      }
    });
    this.#writing = writing;
    return writing;
  }

  dispose(): void {
    this.#generation++;
    this.#stopEvents?.();
    this.#stopEvents = null;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#connection = null;
  }

  #commit(changed: boolean): void {
    this.#saveLocal();
    if (changed) {
      this.#changed();
    }
    this.#scheduleWrite();
  }

  #changed(): void {
    this.revision++;
    this.options.onChange();
    for (const listener of this.#listeners) {
      listener();
    }
  }

  #scheduleWrite(): void {
    if (this.#mode !== "profile" || !this.#connection?.writable || this.#timer) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.flush();
    }, this.#writeDelayMs);
  }

  #saveLocal(): void {
    if (this.#scope === null) {
      return;
    }
    try {
      this.#storage()?.setItem(
        localKey(this.#scope),
        JSON.stringify({
          profileId: this.#local.profileId,
          open: Object.fromEntries(this.#local.open),
          pending: Object.fromEntries(this.#local.pending),
        }),
      );
    } catch {
      // The in-memory state still applies when storage is unavailable or full.
    }
  }

  #current(generation: number): boolean {
    return generation === this.#generation && this.#connection !== null;
  }

  async #read(generation: number): Promise<boolean> {
    const connection = this.#connection;
    if (!connection?.client || !connection.profileId) {
      return false;
    }
    let result: UsersPrefsGetResult;
    try {
      result = await connection.client.request<UsersPrefsGetResult>("users.prefs.get", {
        keys: [SIDEBAR_DISCLOSURE_PREFERENCE_KEY],
      });
    } catch {
      // Unreachable for now: keep the local copy and try again on the next connection.
      return false;
    }
    if (!this.#current(generation)) {
      return false;
    }
    if (result.status !== "ok") {
      // A connection without a durable profile keeps the choices on this device.
      this.#mode = "local";
      return false;
    }
    const raw = Object.hasOwn(result.entries, SIDEBAR_DISCLOSURE_PREFERENCE_KEY)
      ? result.entries[SIDEBAR_DISCLOSURE_PREFERENCE_KEY]
      : null;
    this.#remote = { raw, map: parseSidebarDisclosure(raw) };
    this.#mode = "profile";
    return true;
  }

  async #load(generation: number): Promise<void> {
    if (!(await this.#read(generation)) || !this.#remote) {
      return;
    }
    if (!this.#connection?.writable) {
      this.#local.pending.clear();
    }
    const next = applyPending(this.#remote.map, this.#local.pending);
    const changed = !sameMap(next, this.#local.open);
    this.#local.open = next;
    this.#commit(changed);
  }

  async #write(generation: number): Promise<void> {
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
      const connection = this.#connection;
      const remote = this.#remote;
      if (!this.#current(generation) || !connection?.client || !remote) {
        return;
      }
      const sent = new Map(this.#local.pending);
      const next = applyPending(remote.map, sent);
      const value = serialize(next);
      let result: UsersPrefsSetResult;
      try {
        result = await connection.client.request<UsersPrefsSetResult>("users.prefs.set", {
          entries: { [SIDEBAR_DISCLOSURE_PREFERENCE_KEY]: value },
          expectedEntries: { [SIDEBAR_DISCLOSURE_PREFERENCE_KEY]: remote.raw },
        });
      } catch {
        // Kept pending, locally too, and sent with the next choice or connection.
        return;
      } finally {
        invalidateUserPreferences(connection.client);
      }
      if (!this.#current(generation)) {
        return;
      }
      if (result.status === "ok") {
        this.#remote = { raw: value, map: next };
        for (const [id, state] of sent) {
          if (this.#local.pending.get(id) === state) {
            this.#local.pending.delete(id);
          }
        }
        this.#saveLocal();
        if (this.#local.pending.size) {
          this.#scheduleWrite();
        }
        return;
      }
      if (result.status !== "conflict") {
        this.#mode = "local";
        return;
      }
      // Another device wrote first: read its value and apply only this device's choices on top.
      await this.#load(generation);
    }
  }
}

function sameMap(left: DisclosureMap, right: DisclosureMap): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const [id, state] of left) {
    if (right.get(id) !== state) {
      return false;
    }
  }
  return true;
}
