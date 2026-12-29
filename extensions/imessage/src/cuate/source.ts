import { createDedupeCache } from "openclaw/plugin-sdk/dedupe-runtime";
import type { CuateClient } from "./client.js";
import { openCuateHookDelivery, type CuateHookKeys } from "./hook.js";
import { cuateEventChatId, mapCuateEvent, type CuateChat, type CuateIngressRaw } from "./map.js";

export type { CuateIngressRaw } from "./map.js";

const CUATE_CATCH_UP_MAX_PAGES = 25;
const SEEN_DELIVERIES_MAX = 4_096;
const SEEN_DELIVERIES_TTL_MS = 60 * 60_000;

type CuateLog = { info?: (message: string) => void; warn?: (message: string) => void };

export type CuateCursorStore = {
  load: () => Promise<string | null>;
  save: (cursor: string) => Promise<void>;
};

export function createCuateInbound(params: {
  accountId: string;
  client: Pick<CuateClient, "chats" | "changes">;
  admit: (raw: CuateIngressRaw, opts: { catchup?: boolean }) => Promise<void>;
  cursor: CuateCursorStore;
  log?: CuateLog;
  maxCatchUpPages?: number;
}) {
  let chats: Map<string, CuateChat> | undefined;

  async function readChats(): Promise<Map<string, CuateChat>> {
    chats = new Map((await params.client.chats()).map((chat) => [chat.id, chat]));
    return chats;
  }

  async function chatFor(chatId: string | null): Promise<CuateChat | undefined> {
    if (!chatId) {
      return undefined;
    }
    return (chats ?? (await readChats())).get(chatId) ?? (await readChats()).get(chatId);
  }

  async function admitEvent(event: string, data: unknown, catchup: boolean): Promise<boolean> {
    if (event !== "message.new" && event !== "message.edited" && event !== "reaction") {
      return false;
    }
    const mapped = mapCuateEvent({
      event,
      data,
      chat: await chatFor(cuateEventChatId(event, data)),
    });
    if (!mapped) {
      params.log?.warn?.(
        `imessage cuate: dropped ${event} for account ${params.accountId}: unknown chat or malformed event`,
      );
      return false;
    }
    await params.admit(mapped.raw, catchup ? { catchup: true } : {});
    return true;
  }

  return {
    deliver: async (event: string, data: unknown): Promise<"admitted" | "ignored"> =>
      (await admitEvent(event, data, false)) ? "admitted" : "ignored",
    catchUp: async () => {
      let since = await params.cursor.load();
      let admitted = 0;
      let reset = false;
      let more = false;
      for (let page = 0; page < (params.maxCatchUpPages ?? CUATE_CATCH_UP_MAX_PAGES); page++) {
        const changes = await params.client.changes(since);
        if (changes.reset) {
          reset = true;
          if (since !== null) {
            params.log?.warn?.(
              `imessage cuate: account ${params.accountId} cursor was reset by the server (another Messages store); catch-up restarts from now`,
            );
          }
          await params.cursor.save(changes.cursor);
          return { admitted, reset, more: false };
        }
        for (const message of changes.messages) {
          const edited = Boolean(
            message && typeof message === "object" && (message as { edited?: unknown }).edited,
          );
          if (await admitEvent(edited ? "message.edited" : "message.new", { message }, true)) {
            admitted++;
          }
        }
        for (const reaction of changes.reactions) {
          if (await admitEvent("reaction", reaction, true)) {
            admitted++;
          }
        }
        await params.cursor.save(changes.cursor);
        since = changes.cursor;
        more = changes.more;
        if (!more) {
          break;
        }
      }
      return { admitted, reset, more };
    },
  };
}

export type CuateHookAccount = {
  accountId: string;
  secrets: readonly string[];
  keys: CuateHookKeys;
  deliver: (event: string, data: unknown) => Promise<unknown>;
};

export type CuateHookResponse = { status: number; reason: string };

export function createCuateHookReceiver(options: { nowMs?: () => number } = {}) {
  const accounts = new Map<symbol, CuateHookAccount>();
  const seen = createDedupeCache({ maxSize: SEEN_DELIVERIES_MAX, ttlMs: SEEN_DELIVERIES_TTL_MS });
  const nowMs = options.nowMs ?? Date.now;

  return {
    register(account: CuateHookAccount): () => void {
      const handle = Symbol(account.accountId);
      accounts.set(handle, account);
      return () => {
        accounts.delete(handle);
      };
    },
    size: () => accounts.size,
    async handle(request: {
      header: string | undefined;
      body: string;
    }): Promise<CuateHookResponse> {
      if (accounts.size === 0) {
        return { status: 404, reason: "no Cuate account is running" };
      }
      let refusal: CuateHookResponse = { status: 401, reason: "bad signature" };
      for (const account of accounts.values()) {
        const opened = openCuateHookDelivery({
          header: request.header,
          body: request.body,
          secrets: account.secrets,
          keys: account.keys,
          nowMs: nowMs(),
        });
        if (!opened.ok) {
          if (opened.status === 400 || opened.reason === "stale") {
            refusal = { status: opened.status, reason: opened.reason };
          }
          continue;
        }
        const key = `${account.accountId}:${opened.id}`;
        if (seen.peek(key)) {
          return { status: 200, reason: "duplicate" };
        }
        try {
          await account.deliver(opened.event, opened.data);
        } catch {
          return { status: 500, reason: "admission failed" };
        }
        seen.check(key);
        return { status: 200, reason: "accepted" };
      }
      return refusal;
    },
  };
}
