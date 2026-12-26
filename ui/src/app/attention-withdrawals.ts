// Catches this page up on the notifications withdrawn from this device while it was away: when the
// page opens, when it comes back to the front, and when its service worker receives any push. The
// Gateway keeps the withdrawals (attention.withdrawals.since); this page keeps how far it has read,
// per Gateway, and its service worker closes what each withdrawal names.
import { listen } from "../lib/reactive/listener.ts";
import {
  applyAttentionWithdrawals,
  readAttentionWithdrawal,
  type AttentionWithdrawal,
} from "./local-attention-notifications.ts";

export const ATTENTION_WITHDRAWALS_METHOD = "attention.withdrawals.since";
export const ATTENTION_SYNC_MESSAGE = "openclaw-attention-sync";
const CURSOR_KEY_PREFIX = "openclaw.attention.withdrawals.cursor.v1:";
const MAX_PAGES = 20;

type WithdrawalsClient = {
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>;
};

type CursorStorage = Pick<Storage, "getItem" | "setItem">;

function readPage(value: unknown) {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    !Array.isArray(record.withdrawals) ||
    typeof record.cursor !== "string" ||
    typeof record.complete !== "boolean"
  ) {
    return null;
  }
  return {
    withdrawals: record.withdrawals.flatMap((entry) => readAttentionWithdrawal(entry) ?? []),
    cursor: record.cursor,
    complete: record.complete,
  };
}

function defaultStorage(): CursorStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function startAttentionWithdrawalSync(
  client: WithdrawalsClient,
  options: {
    gatewayUrl: string;
    storage?: CursorStorage | null;
    apply?: (withdrawals: readonly AttentionWithdrawal[]) => Promise<void>;
  },
): () => void {
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const apply = options.apply ?? applyAttentionWithdrawals;
  const key = CURSOR_KEY_PREFIX + options.gatewayUrl;
  let stopped = false;
  let running: Promise<void> | null = null;
  let again = false;

  const readCursor = () => {
    try {
      return storage?.getItem(key) ?? "";
    } catch {
      return "";
    }
  };
  const writeCursor = (cursor: string) => {
    try {
      storage?.setItem(key, cursor);
    } catch {
      // A cursor that is not kept only means reading again from the start next time.
    }
  };
  const catchUp = async () => {
    for (let page = 0; page < MAX_PAGES; page += 1) {
      if (stopped) {
        return;
      }
      const result = readPage(
        await client.request(ATTENTION_WITHDRAWALS_METHOD, { cursor: readCursor() }),
      );
      if (!result || stopped) {
        return;
      }
      await apply(result.withdrawals);
      writeCursor(result.cursor);
      if (result.complete) {
        return;
      }
    }
  };
  const sync = (): Promise<void> => {
    if (stopped) {
      return Promise.resolve();
    }
    if (running) {
      again = true;
      return running;
    }
    running = catchUp()
      .catch(() => undefined)
      .finally(() => {
        running = null;
        if (again) {
          again = false;
          void sync();
        }
      });
    return running;
  };
  const syncWhenVisible = () => {
    if (document.visibilityState === "visible") {
      void sync();
    }
  };
  const stops = [
    listen(document, "visibilitychange", syncWhenVisible),
    listen(window, "pageshow", syncWhenVisible),
  ];
  const worker = globalThis.navigator?.serviceWorker;
  if (worker) {
    stops.push(
      listen(worker, "message", (event: Event) => {
        const data: unknown = (event as MessageEvent).data;
        if (
          typeof data === "object" &&
          data !== null &&
          (data as { type?: unknown }).type === ATTENTION_SYNC_MESSAGE
        ) {
          void sync();
        }
      }),
    );
  }
  void sync();
  return () => {
    stopped = true;
    for (const stop of stops) {
      stop();
    }
  };
}
