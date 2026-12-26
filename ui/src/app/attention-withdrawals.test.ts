/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ATTENTION_SYNC_MESSAGE,
  ATTENTION_WITHDRAWALS_METHOD,
  startAttentionWithdrawalSync,
} from "./attention-withdrawals.ts";
import type { AttentionWithdrawal } from "./local-attention-notifications.ts";

const AT = 1_800_000_000_000;
let visibility: DocumentVisibilityState = "visible";
let stop: (() => void) | undefined;
let worker: EventTarget;

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

function start(
  pages: Array<{ withdrawals: AttentionWithdrawal[]; cursor: string; complete: boolean }>,
) {
  const storage = memoryStorage();
  const applied: AttentionWithdrawal[][] = [];
  const cursors: unknown[] = [];
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    expect(method).toBe(ATTENTION_WITHDRAWALS_METHOD);
    cursors.push(params.cursor);
    const cursor = typeof params.cursor === "string" && params.cursor ? params.cursor : "0";
    return pages.shift() ?? { withdrawals: [], cursor, complete: true };
  });
  stop = startAttentionWithdrawalSync(
    { request },
    {
      gatewayUrl: "wss://gateway.example.test",
      storage,
      apply: async (withdrawals) => void applied.push([...withdrawals]),
    },
  );
  return { request, applied, cursors, storage };
}

beforeEach(() => {
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  worker = new EventTarget();
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
});

afterEach(() => {
  stop?.();
  stop = undefined;
  Reflect.deleteProperty(navigator, "serviceWorker");
  vi.restoreAllMocks();
});

const withdrawal = (thread: string): AttentionWithdrawal => ({ thread, tags: [], at: AT });

describe("catching up on withdrawals", () => {
  it("reads every page when the page opens, and keeps the cursor for this Gateway", async () => {
    const { applied, cursors, storage } = start([
      { withdrawals: [withdrawal("a")], cursor: "5", complete: false },
      { withdrawals: [withdrawal("b")], cursor: "9", complete: true },
    ]);
    await vi.waitFor(() => expect(applied).toHaveLength(2));
    expect(cursors).toEqual(["", "5"]);
    expect(applied.flat().map(({ thread }) => thread)).toEqual(["a", "b"]);
    expect([...storage.values]).toEqual([
      ["openclaw.attention.withdrawals.cursor.v1:wss://gateway.example.test", "9"],
    ]);
  });

  it("catches up again when the page comes back to the front", async () => {
    const { request } = start([]);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  });

  it("catches up when its service worker receives any push", async () => {
    const { request } = start([]);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    worker.dispatchEvent(new MessageEvent("message", { data: { type: ATTENTION_SYNC_MESSAGE } }));
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    worker.dispatchEvent(new MessageEvent("message", { data: { type: "sw-updated" } }));
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(2);
  });
});
