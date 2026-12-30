import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { SidebarChildExpansion } from "./app-sidebar-child-expansion.ts";
import {
  SIDEBAR_DISCLOSURE_ENTRY_CAP,
  SIDEBAR_DISCLOSURE_PREFERENCE_KEY,
  SidebarDisclosureStore,
  parseSidebarDisclosure,
  sidebarDisclosureId,
  type SidebarDisclosureConnection,
} from "./sidebar-disclosure-store.ts";

const KEY = SIDEBAR_DISCLOSURE_PREFERENCE_KEY;
const GATEWAY = "wss://gateway.example.test/ws";
const parent = "agent:main:dashboard:morning-brief-result";
const peer = "agent:main:dashboard:weekly-review";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, value),
  };
}

type Listener = (event: { event: string; payload?: unknown }) => void;

/** One profile's preferences on a Gateway, shared by every device that signs in to it. */
function createProfileServer(options: { durable?: boolean } = {}) {
  const entries: Record<string, unknown> = {};
  const listeners = new Set<Listener>();
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const request = async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params: structuredClone(params) });
    if (options.durable === false) {
      return { status: "no_durable_identity" };
    }
    if (method === "users.prefs.get") {
      return {
        status: "ok",
        entries: Object.hasOwn(entries, KEY) ? { [KEY]: structuredClone(entries[KEY]) } : {},
      };
    }
    if (method === "users.prefs.set") {
      const expected = (params.expectedEntries as Record<string, unknown> | undefined)?.[KEY];
      const current = Object.hasOwn(entries, KEY) ? entries[KEY] : null;
      if (JSON.stringify(expected ?? null) !== JSON.stringify(current)) {
        return { status: "conflict" };
      }
      entries[KEY] = structuredClone((params.entries as Record<string, unknown>)[KEY]);
      for (const listener of listeners) {
        listener({ event: "users.prefs.changed", payload: { profileId: "sam", keys: [KEY] } });
      }
      return { status: "ok" };
    }
    throw new Error("unexpected " + method);
  };
  const device = (profileId: string | null = "sam"): SidebarDisclosureConnection => ({
    scope: GATEWAY,
    client: { request } as unknown as GatewayBrowserClient,
    profileId,
    writable: true,
    subscribeEvents: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const writes = () => calls.filter((call) => call.method === "users.prefs.set");
  return { entries, calls, device, writes };
}

function createDevice(storage = memoryStorage()) {
  const onChange = vi.fn();
  const store = new SidebarDisclosureStore({ onChange, storage: () => storage, writeDelayMs: 500 });
  return { store, storage, onChange };
}

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SidebarDisclosureStore", () => {
  it("keeps a toggled disclosure through a reload and renders it before any read", async () => {
    const server = createProfileServer();
    const first = createDevice();
    first.store.synchronize(server.device());
    await settle();
    first.store.set("children", parent, true, "main");
    await vi.advanceTimersByTimeAsync(500);
    expect(server.writes()).toHaveLength(1);

    // The reloaded page reads its local copy synchronously, before it has a connection.
    const callsBefore = server.calls.length;
    const reloaded = createDevice(first.storage);
    reloaded.store.synchronize({ ...server.device(), client: null });
    expect(reloaded.store.get("children", parent, "main")).toBe(true);
    expect(server.calls).toHaveLength(callsBefore);
    reloaded.store.synchronize(server.device());
    await settle();
    expect(reloaded.store.get("children", parent, "main")).toBe(true);
    expect(reloaded.store.mode).toBe("profile");
  });

  it("opens a second device with the same profile in the saved state", async () => {
    const server = createProfileServer();
    const desktop = createDevice();
    desktop.store.synchronize(server.device());
    await settle();
    desktop.store.set("children", parent, true, "main");
    desktop.store.set("automation", "automation:job-morning", false, "main");
    desktop.store.set("earlier", "automation:job-morning", true, "main");
    desktop.store.set("list", "history", true);
    await desktop.store.flush();

    const phone = createDevice();
    phone.store.synchronize(server.device());
    // Never toggled on this device: the default applies until the profile answers.
    expect(phone.store.get("children", parent, "main")).toBeUndefined();
    await settle();
    expect(phone.store.get("children", parent, "main")).toBe(true);
    expect(phone.store.get("automation", "automation:job-morning", "main")).toBe(false);
    expect(phone.store.get("earlier", "automation:job-morning", "main")).toBe(true);
    expect(phone.store.get("list", "history")).toBe(true);
    expect(phone.store.get("children", peer, "main")).toBeUndefined();
    expect(phone.onChange).toHaveBeenCalled();
  });

  it("applies a change from another open device when the profile announces it", async () => {
    const server = createProfileServer();
    const desktop = createDevice();
    const phone = createDevice();
    desktop.store.synchronize(server.device());
    phone.store.synchronize(server.device());
    await settle();
    phone.onChange.mockClear();
    desktop.store.set("children", parent, true, "main");
    await desktop.store.flush();
    await settle();
    expect(phone.store.get("children", parent, "main")).toBe(true);
    expect(phone.onChange).toHaveBeenCalled();
  });

  it("debounces writes and keeps both devices' choices when they write at once", async () => {
    const server = createProfileServer();
    const desktop = createDevice();
    const phone = createDevice();
    desktop.store.synchronize(server.device());
    phone.store.synchronize({ ...server.device(), subscribeEvents: undefined });
    await settle();
    desktop.store.set("children", parent, true, "main");
    desktop.store.set("children", parent, false, "main");
    desktop.store.set("children", parent, true, "main");
    phone.store.set("children", peer, true, "main");
    await vi.advanceTimersByTimeAsync(499);
    expect(server.writes()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    // One write per device; the phone's compare-and-set lost, read the desktop's, and retried.
    const saved = parseSidebarDisclosure(server.entries[KEY]);
    expect(saved.get(sidebarDisclosureId("children", parent, "main"))).toBe(true);
    expect(saved.get(sidebarDisclosureId("children", peer, "main"))).toBe(true);
    expect(server.writes().length).toBe(3);
    expect(desktop.store.pendingCount).toBe(0);
    expect(phone.store.pendingCount).toBe(0);
  });

  it("prunes this agent's chats and automation groups that no longer exist", async () => {
    const server = createProfileServer();
    const device = createDevice();
    device.store.synchronize(server.device());
    await settle();
    device.store.set("children", parent, true, "main");
    device.store.set("children", peer, true, "main");
    device.store.set("children", "agent:ops:dashboard:other", true, "ops");
    device.store.set("automation", "automation:job-gone", false, "main");
    device.store.set("earlier", "automation:job-gone", true, "main");
    device.store.set("automation", "automation:job-kept", false, "main");
    device.store.set("section", "pinned", false, "main");
    await device.store.flush();

    expect(device.store.prune(["children"], "main", [parent])).toBe(1);
    expect(device.store.prune(["automation", "earlier"], "main", ["automation:job-kept"])).toBe(2);
    await device.store.flush();
    const saved = parseSidebarDisclosure(server.entries[KEY]);
    expect([...saved.keys()].toSorted()).toEqual(
      [
        sidebarDisclosureId("children", parent, "main"),
        sidebarDisclosureId("children", "agent:ops:dashboard:other", "ops"),
        sidebarDisclosureId("automation", "automation:job-kept", "main"),
        sidebarDisclosureId("section", "pinned", "main"),
      ].toSorted(),
    );
  });

  it("bounds the map to the newest choices within the profile value limit", async () => {
    const server = createProfileServer();
    const device = createDevice();
    device.store.synchronize(server.device());
    await settle();
    for (let index = 0; index < SIDEBAR_DISCLOSURE_ENTRY_CAP + 30; index++) {
      device.store.set("children", "agent:main:dashboard:chat-" + index, index % 2 === 0, "main");
    }
    await device.store.flush();
    const saved = parseSidebarDisclosure(server.entries[KEY]);
    expect(saved.size).toBe(SIDEBAR_DISCLOSURE_ENTRY_CAP);
    expect(saved.has(sidebarDisclosureId("children", "agent:main:dashboard:chat-0", "main"))).toBe(
      false,
    );
    expect(device.store.get("children", "agent:main:dashboard:chat-149", "main")).toBe(false);
    expect(new TextEncoder().encode(JSON.stringify(server.entries[KEY])).length).toBeLessThan(4096);
  });

  it("stores only opaque ids and booleans, never a key, title or group name", async () => {
    const server = createProfileServer();
    const device = createDevice();
    device.store.synchronize(server.device());
    await settle();
    device.store.set("section", "category:Family trip", false, "main");
    device.store.set("children", parent, true, "main");
    await device.store.flush();
    const text = JSON.stringify(server.entries[KEY]) + JSON.stringify([...readAll(device.storage)]);
    for (const secret of ["Family", "trip", "morning-brief", "dashboard", "main"]) {
      expect(text).not.toContain(secret);
    }
    expect(server.entries[KEY]).toEqual({
      v: 1,
      open: expect.any(Object),
    });
    for (const value of Object.values((server.entries[KEY] as { open: object }).open)) {
      expect(typeof value).toBe("boolean");
    }
  });

  it("keeps choices on the device for a connection without a durable profile", async () => {
    const server = createProfileServer();
    const guest = createDevice();
    guest.store.synchronize(server.device(null));
    guest.store.set("children", parent, true, "main");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.calls).toHaveLength(0);
    expect(guest.store.mode).toBe("local");
    const reloaded = createDevice(guest.storage);
    reloaded.store.synchronize(server.device(null));
    expect(reloaded.store.get("children", parent, "main")).toBe(true);

    const anonymous = createProfileServer({ durable: false });
    const device = createDevice();
    device.store.synchronize(anonymous.device());
    await settle();
    device.store.set("children", peer, true, "main");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(device.store.mode).toBe("local");
    expect(anonymous.writes()).toHaveLength(0);
    expect(device.store.get("children", peer, "main")).toBe(true);
  });

  it("never shows one person's choices to another person on the same device", async () => {
    const server = createProfileServer();
    const device = createDevice();
    device.store.synchronize(server.device("sam"));
    await settle();
    device.store.set("children", parent, true, "main");
    await device.store.flush();
    const other = createDevice(device.storage);
    other.store.synchronize(createProfileServer().device("alex"));
    expect(other.store.get("children", parent, "main")).toBeUndefined();
  });

  it("sends a choice made before the first connection once the profile answers", async () => {
    const server = createProfileServer();
    const offline = createDevice();
    offline.store.synchronize({ ...server.device(), client: null });
    offline.store.set("children", parent, true, "main");
    const reloaded = createDevice(offline.storage);
    reloaded.store.synchronize(server.device());
    await settle();
    await vi.advanceTimersByTimeAsync(500);
    expect(
      parseSidebarDisclosure(server.entries[KEY]).get(
        sidebarDisclosureId("children", parent, "main"),
      ),
    ).toBe(true);
    expect(reloaded.store.get("children", parent, "main")).toBe(true);
  });
});

function* readAll(storage: Storage) {
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index)!;
    yield [key, storage.getItem(key)];
  }
}

describe("SidebarDisclosureStore on a Gateway without profile preferences", () => {
  it("saves and applies nothing, as before", async () => {
    const server = createProfileServer();
    const device = createDevice();
    device.store.synchronize(server.device());
    await settle();
    device.store.set("children", parent, true, "main");
    await device.store.flush();
    device.store.synchronize({ ...server.device(), client: null, supported: false });
    expect(device.store.get("children", parent, "main")).toBeUndefined();
    device.store.set("children", peer, true, "main");
    expect(device.store.prune(["children"], "main", [])).toBe(0);
    const reloaded = createDevice(device.storage);
    reloaded.store.synchronize({ ...server.device(), client: null });
    expect(reloaded.store.get("children", peer, "main")).toBeUndefined();
    expect(reloaded.store.get("children", parent, "main")).toBe(true);
  });
});

describe("SidebarChildExpansion with a saved choice", () => {
  it("opens a parent saved open and saves each toggle", () => {
    const saved = new Map<string, boolean>();
    const children = new SidebarChildExpansion(() => {});
    children.persistence = {
      get: (key) => saved.get(key),
      set: (key, expanded) => void saved.set(key, expanded),
    };
    expect(children.isExpanded(parent)).toBe(false);
    saved.set(parent, true);
    expect(children.isExpanded(parent)).toBe(true);
    expect(children.toggle(parent)).toEqual({ expanded: false });
    expect(saved.get(parent)).toBe(false);
    // A change from another device wins over this page's own last toggle.
    saved.set(parent, true);
    expect(children.isExpanded(parent)).toBe(true);
  });
});
