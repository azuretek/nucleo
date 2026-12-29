import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCuateClient, CuateRequestError, resolveCuateChatId } from "./client.js";

type Call = { method: string; path: string; auth?: string; body?: unknown };

let server: Server;
let baseUrl: string;
let calls: Call[];
let reply: (call: Call) => { status: number; body: unknown };

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

beforeEach(async () => {
  calls = [];
  reply = () => ({ status: 200, body: {} });
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const call: Call = {
      method: req.method ?? "",
      path: req.url ?? "",
      auth: req.headers.authorization,
      body: await readBody(req),
    };
    calls.push(call);
    const { status, body } = reply(call);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  server = createServer((req, res) => {
    void handle(req, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

describe("Cuate client", () => {
  it("sends text with the bearer token and a fresh client key", async () => {
    reply = () => ({
      status: 200,
      body: { status: "sent", clientKey: "x", messageId: "GUID-OUT" },
    });
    const client = createCuateClient({ url: baseUrl, token: "tok-agent" });
    const result = await client.send("7", { text: "hello", replyTo: "GUID-IN" });
    expect(result.messageId).toBe("GUID-OUT");
    expect(calls[0]).toMatchObject({
      method: "POST",
      path: "/api/v1/chats/7/messages",
      auth: "Bearer tok-agent",
    });
    const body = calls[0]?.body as Record<string, unknown>;
    expect(body).toMatchObject({ text: "hello", replyTo: "GUID-IN" });
    expect(String(body.clientKey)).toMatch(/^[A-Za-z0-9_-]{8,100}$/);
  });

  it("calls typing, read, react and edit on their routes", async () => {
    const client = createCuateClient({ url: baseUrl + "/", token: "tok" });
    await client.typing("7", true);
    await client.read("7");
    await client.react("7", "GUID-A", { emoji: "❤️" });
    await client.react("7", "GUID-A", { emoji: "❤️", remove: true });
    await client.edit("7", "GUID-B", "fixed");
    expect(calls.map((c) => [c.method, c.path, c.body])).toEqual([
      ["POST", "/api/v1/chats/7/typing", { typing: true }],
      ["POST", "/api/v1/chats/7/read", undefined],
      ["POST", "/api/v1/chats/7/messages/GUID-A/reactions", { emoji: "❤️" }],
      ["POST", "/api/v1/chats/7/messages/GUID-A/reactions", { emoji: "❤️", remove: true }],
      ["PUT", "/api/v1/chats/7/messages/GUID-B/text", { text: "fixed" }],
    ]);
  });

  it("encodes path segments so a message id cannot reach another route", async () => {
    const client = createCuateClient({ url: baseUrl, token: "tok" });
    await client.edit("7", "../../settings", "x");
    expect(calls[0]?.path).toBe("/api/v1/chats/7/messages/..%2F..%2Fsettings/text");
  });

  it("reads changes from a cursor and the chat list", async () => {
    reply = (call) =>
      call.path.startsWith("/api/v1/changes")
        ? {
            status: 200,
            body: {
              cursor: "v1.2",
              more: false,
              messages: [],
              reactions: [],
              unsent: [],
              reads: [],
            },
          }
        : {
            status: 200,
            body: {
              chats: [
                {
                  id: "7",
                  name: "A",
                  isGroup: false,
                  service: "iMessage",
                  participants: ["+15555550100"],
                },
              ],
            },
          };
    const client = createCuateClient({ url: baseUrl, token: "tok" });
    expect((await client.changes("v1.1")).cursor).toBe("v1.2");
    expect(calls[0]?.path).toBe("/api/v1/changes?since=v1.1&limit=200");
    await client.changes(null);
    expect(calls[1]?.path).toBe("/api/v1/changes?limit=200");
    expect((await client.chats())[0]?.id).toBe("7");
    expect(calls[2]?.path).toBe("/api/v1/chats?limit=500");
  });

  it("names the server's error code and status, never the token", async () => {
    reply = () => ({
      status: 403,
      body: { error: { code: "forbidden", message: "This token cannot send." } },
    });
    const client = createCuateClient({ url: baseUrl, token: "tok-secret-value" });
    const error = await client.send("7", { text: "x" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CuateRequestError);
    expect(error).toMatchObject({ status: 403, code: "forbidden" });
    expect((error as Error).message).not.toContain("tok-secret-value");
  });

  it("refuses a plain http URL that is not loopback", () => {
    expect(() => createCuateClient({ url: "http://cuate.example.ts.net", token: "t" })).toThrow(
      /https/,
    );
  });
});

describe("resolveCuateChatId", () => {
  const chats = async () => [
    { id: "7", name: "A", isGroup: false, service: "iMessage", participants: ["+15555550100"] },
    { id: "9", name: "B", isGroup: false, service: "SMS", participants: ["+15555550100"] },
    {
      id: "8",
      name: "G",
      isGroup: true,
      service: "iMessage",
      participants: ["+15555550100", "jordan@example.com"],
    },
  ];

  it("uses a chat id as is and finds a direct chat by handle and service", async () => {
    expect(await resolveCuateChatId("chat_id:8", { chats })).toBe("8");
    expect(await resolveCuateChatId("imessage:+1 (555) 555-0100", { chats })).toBe("7");
    expect(await resolveCuateChatId("sms:+15555550100", { chats })).toBe("9");
    expect(await resolveCuateChatId("+15555550100", { chats })).toBe("7");
  });

  it("refuses a handle with no direct chat and a chat guid it cannot map", async () => {
    await expect(resolveCuateChatId("imessage:riley@example.com", { chats })).rejects.toThrow(
      /no direct chat/,
    );
    await expect(resolveCuateChatId("chat_guid:iMessage;+;chat1", { chats })).rejects.toThrow(
      /chat_guid/,
    );
  });
});
