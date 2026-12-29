import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { CuateChangeList } from "./client.js";
import type { CuateChat } from "./map.js";
import { createCuateHookReceiver, createCuateInbound, type CuateIngressRaw } from "./source.js";

const NOW_MS = Date.UTC(2026, 11, 29, 18, 0, 0);
const KEY = randomBytes(32);
const keys = new Map([["kfixture", KEY]]);
const dm: CuateChat = {
  id: "7",
  name: "Avery Quinn",
  isGroup: false,
  service: "iMessage",
  participants: ["+15555550100"],
};
const group: CuateChat = {
  id: "8",
  name: "Book club",
  isGroup: true,
  service: "iMessage",
  participants: ["jordan@example.com"],
};

function jwe(data: unknown): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "dir", enc: "A256GCM", kid: "kfixture" }),
  ).toString("base64url");
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", KEY, iv);
  c.setAAD(Buffer.from(header, "ascii"));
  const ct = Buffer.concat([c.update(JSON.stringify(data), "utf8"), c.final()]);
  return [
    header,
    "",
    iv.toString("base64url"),
    ct.toString("base64url"),
    c.getAuthTag().toString("base64url"),
  ].join(".");
}

function signed(id: string, event: string, data: unknown, secret: string, tMs = NOW_MS) {
  const body = JSON.stringify({ id, event, sentAt: new Date(tMs).toISOString(), jwe: jwe(data) });
  const t = Math.floor(tMs / 1000);
  return {
    body,
    header:
      "t=" +
      t +
      ",v1=" +
      createHmac("sha256", secret)
        .update(t + "." + body)
        .digest("hex"),
  };
}

const msg = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  chatId: "7",
  fromMe: false,
  sender: "+15555550100",
  text: "hi " + id,
  sentAt: "2026-12-29T17:59:00.000Z",
  attachments: [],
  payloads: 0,
  reactions: [],
  service: "iMessage",
  ...over,
});

function harness(chats: CuateChat[] = [dm, group]) {
  const admitted: Array<{ raw: CuateIngressRaw; catchup?: boolean }> = [];
  let cursor: string | null = null;
  const pages: CuateChangeList[] = [];
  const client = {
    chats: vi.fn(async () => chats),
    changes: vi.fn(
      async (_since: string | null) =>
        pages.shift() ?? {
          cursor: "v1.end",
          more: false,
          messages: [],
          reactions: [],
          unsent: [],
          reads: [],
        },
    ),
  };
  const warn = vi.fn();
  const inbound = createCuateInbound({
    accountId: "default",
    client,
    admit: async (raw, opts) => {
      admitted.push({ raw, ...(opts.catchup ? { catchup: true } : {}) });
    },
    cursor: {
      load: async () => cursor,
      save: async (next) => {
        cursor = next;
      },
    },
    log: { warn },
  });
  return {
    inbound,
    admitted,
    client,
    pages,
    warn,
    getCursor: () => cursor,
    setCursor: (c: string) => {
      cursor = c;
    },
  };
}

describe("Cuate hook receiver", () => {
  it("hands a verified delivery to the account whose secret signed it", async () => {
    const receiver = createCuateHookReceiver({ nowMs: () => NOW_MS });
    const a = harness();
    const b = harness();
    receiver.register({ accountId: "a", secrets: ["secret-a"], keys, deliver: a.inbound.deliver });
    receiver.register({ accountId: "b", secrets: ["secret-b"], keys, deliver: b.inbound.deliver });
    const { header, body } = signed("dlv-1", "message.new", { message: msg("G1") }, "secret-b");
    expect(await receiver.handle({ header, body })).toMatchObject({ status: 200 });
    expect(a.admitted).toHaveLength(0);
    expect(b.admitted.map((x) => x.raw.cuate.eventId)).toEqual(["message.new:G1"]);
  });

  it("answers 401 for a bad signature and for a stale timestamp, and admits nothing", async () => {
    const receiver = createCuateHookReceiver({ nowMs: () => NOW_MS });
    const h = harness();
    receiver.register({ accountId: "a", secrets: ["secret-a"], keys, deliver: h.inbound.deliver });
    const bad = signed("dlv-1", "message.new", { message: msg("G1") }, "not-it");
    expect(await receiver.handle(bad)).toMatchObject({ status: 401, reason: "bad signature" });
    const stale = signed(
      "dlv-2",
      "message.new",
      { message: msg("G2") },
      "secret-a",
      NOW_MS - 6 * 60_000,
    );
    expect(await receiver.handle(stale)).toMatchObject({ status: 401, reason: "stale" });
    expect(h.admitted).toHaveLength(0);
  });

  it("drops a replayed delivery id without admitting it twice", async () => {
    const receiver = createCuateHookReceiver({ nowMs: () => NOW_MS });
    const h = harness();
    receiver.register({ accountId: "a", secrets: ["secret-a"], keys, deliver: h.inbound.deliver });
    const d = signed("dlv-1", "message.new", { message: msg("G1") }, "secret-a");
    expect(await receiver.handle(d)).toMatchObject({ status: 200 });
    expect(await receiver.handle(d)).toMatchObject({ status: 200, reason: "duplicate" });
    expect(h.admitted).toHaveLength(1);
  });

  it("verifies with either secret while the receiver holds both during rotation", async () => {
    const receiver = createCuateHookReceiver({ nowMs: () => NOW_MS });
    const h = harness();
    receiver.register({
      accountId: "a",
      secrets: ["secret-new", "secret-old"],
      keys,
      deliver: h.inbound.deliver,
    });
    expect(
      await receiver.handle(signed("dlv-1", "message.new", { message: msg("G1") }, "secret-old")),
    ).toMatchObject({ status: 200 });
    expect(
      await receiver.handle(signed("dlv-2", "message.new", { message: msg("G2") }, "secret-new")),
    ).toMatchObject({ status: 200 });
    expect(h.admitted).toHaveLength(2);
  });

  it("answers 404 once no account is registered, so the route never admits for a stopped account", async () => {
    const receiver = createCuateHookReceiver({ nowMs: () => NOW_MS });
    const h = harness();
    const unregister = receiver.register({
      accountId: "a",
      secrets: ["secret-a"],
      keys,
      deliver: h.inbound.deliver,
    });
    unregister();
    expect(
      await receiver.handle(signed("dlv-1", "message.new", { message: msg("G1") }, "secret-a")),
    ).toMatchObject({ status: 404 });
  });

  it("answers 500 when admission fails so Cuate retries, and accepts the retry", async () => {
    const receiver = createCuateHookReceiver({ nowMs: () => NOW_MS });
    let fail = true;
    const deliver = vi.fn(async () => {
      if (fail) {
        fail = false;
        throw new Error("queue busy");
      }
      return "admitted" as const;
    });
    receiver.register({ accountId: "a", secrets: ["secret-a"], keys, deliver });
    const d = signed("dlv-1", "message.new", { message: msg("G1") }, "secret-a");
    expect(await receiver.handle(d)).toMatchObject({ status: 500 });
    expect(await receiver.handle(d)).toMatchObject({ status: 200 });
    expect(deliver).toHaveBeenCalledTimes(2);
  });
});

describe("Cuate inbound delivery", () => {
  it("reads the chat list again once for a chat it has not seen, then drops it if still unknown", async () => {
    const h = harness([dm]);
    expect(await h.inbound.deliver("message.new", { message: msg("G9", { chatId: "99" }) })).toBe(
      "ignored",
    );
    expect(h.client.chats).toHaveBeenCalledTimes(2);
    expect(h.admitted).toHaveLength(0);
  });

  it("ignores events the channel does not read", async () => {
    const h = harness();
    expect(
      await h.inbound.deliver("typing", {
        chatId: "7",
        from: "+15555550100",
        kind: "start",
        typing: true,
      }),
    ).toBe("ignored");
    expect(h.admitted).toHaveLength(0);
  });
});

describe("Cuate catch-up", () => {
  it("starts from the head on its first run without replaying history", async () => {
    const h = harness();
    h.pages.push({
      cursor: "v1.head",
      reset: true,
      more: false,
      messages: [],
      reactions: [],
      unsent: [],
      reads: [],
    });
    expect(await h.inbound.catchUp()).toMatchObject({ admitted: 0, reset: true });
    expect(h.client.changes).toHaveBeenCalledWith(null);
    expect(h.getCursor()).toBe("v1.head");
    expect(h.warn).not.toHaveBeenCalled();
  });

  it("replays what changed after the stored cursor, page by page, and stores the last cursor", async () => {
    const h = harness();
    h.setCursor("v1.c0");
    h.pages.push(
      {
        cursor: "v1.c1",
        more: true,
        messages: [msg("G1"), msg("G2", { edited: true, text: "changed" })],
        reactions: [],
        unsent: [],
        reads: [],
      },
      {
        cursor: "v1.c2",
        more: false,
        messages: [msg("G3", { chatId: "8", sender: "jordan@example.com" })],
        reactions: [
          {
            chatId: "7",
            targetId: "G1",
            type: "like",
            emoji: null,
            add: true,
            fromMe: false,
            sender: "+15555550100",
          },
        ],
        unsent: [],
        reads: [],
      },
    );
    expect(await h.inbound.catchUp()).toMatchObject({ admitted: 4, reset: false, more: false });
    expect(h.client.changes.mock.calls.map((c) => c[0])).toEqual(["v1.c0", "v1.c1"]);
    expect(h.admitted.map((x) => x.raw.cuate.eventId)).toEqual([
      "message.new:G1",
      expect.stringMatching(/^message\.edited:G2:/),
      "message.new:G3",
      expect.stringMatching(/^reaction:G1:/),
    ]);
    expect(h.admitted.every((x) => x.catchup)).toBe(true);
    expect(h.getCursor()).toBe("v1.c2");
  });

  it("keeps the cursor where it was when admission fails, so the next pass reads the page again", async () => {
    const admitted: string[] = [];
    let cursor: string | null = "v1.c0";
    const inbound = createCuateInbound({
      accountId: "default",
      client: {
        chats: async () => [dm],
        changes: async () => ({
          cursor: "v1.c1",
          more: false,
          messages: [msg("G1")],
          reactions: [],
          unsent: [],
          reads: [],
        }),
      },
      admit: async () => {
        throw new Error("disk full");
      },
      cursor: {
        load: async () => cursor,
        save: async (next) => {
          cursor = next;
          admitted.push(next);
        },
      },
    });
    await expect(inbound.catchUp()).rejects.toThrow("disk full");
    expect(cursor).toBe("v1.c0");
  });

  it("warns and starts again from the head when the server answers with reset", async () => {
    const h = harness();
    h.setCursor("v1.c9");
    h.pages.push({
      cursor: "v1.newhead",
      reset: true,
      more: false,
      messages: [],
      reactions: [],
      unsent: [],
      reads: [],
    });
    await h.inbound.catchUp();
    expect(h.getCursor()).toBe("v1.newhead");
    expect(h.warn).toHaveBeenCalledWith(expect.stringContaining("reset"));
  });
});
