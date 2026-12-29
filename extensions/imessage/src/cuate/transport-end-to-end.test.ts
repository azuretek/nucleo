import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import { createNonExitingRuntime } from "openclaw/plugin-sdk/runtime-env";
import type { registerPluginHttpRoute as RegisterRoute } from "openclaw/plugin-sdk/webhook-ingress";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markIMessageChatRead, sendIMessageTyping } from "../chat.js";
import { createIMessageDurableIngress } from "../monitor/ingress.js";
import type { IMessagePayload } from "../monitor/types.js";
import { sendMessageIMessage } from "../send.js";
import { installIMessageStateRuntimeForTest } from "../test-support/runtime.js";
import { resolveCuateAccount } from "./account.js";
import { runCuateMonitor } from "./monitor.js";
import { CUATE_HOOK_PATH } from "./route.js";

const routes = vi.hoisted(
  () => new Map<string, { handler: (req: IncomingMessage, res: unknown) => Promise<unknown> }>(),
);

// mock-isolation: the Gateway HTTP server is a local stand-in; the route handler itself is the real one.
vi.mock("openclaw/plugin-sdk/webhook-ingress", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/webhook-ingress")>();
  return {
    ...actual,
    registerPluginHttpRoute: ((params: Parameters<typeof RegisterRoute>[0]) => {
      routes.set(params.path ?? "", { handler: params.handler as never });
      return () => routes.delete(params.path ?? "");
    }) as typeof RegisterRoute,
  };
});

const TOKEN = "agent-token-fixture";
const SECRET = "hook-secret-fixture";
const KEY = randomBytes(32);
const KID = "kfixture";
const AVERY = "+15555550100";

type Recorded = { method: string; path: string; auth?: string; body?: unknown };

function listen(
  handler: (...args: Parameters<RequestListener>) => Promise<void>,
): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, url: "http://127.0.0.1:" + (server.address() as AddressInfo).port });
    });
  });
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

function message(id: string, text: string) {
  return {
    id,
    chatId: "7",
    fromMe: false,
    sender: AVERY,
    text,
    sentAt: new Date().toISOString(),
    attachments: [],
    payloads: 0,
    reactions: [],
    service: "iMessage",
  };
}

function hookDelivery(id: string, event: string, data: unknown, secret = SECRET) {
  const header = Buffer.from(JSON.stringify({ alg: "dir", enc: "A256GCM", kid: KID })).toString(
    "base64url",
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", KEY, iv);
  cipher.setAAD(Buffer.from(header, "ascii"));
  const ct = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
  const jwe = [
    header,
    "",
    iv.toString("base64url"),
    ct.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
  ].join(".");
  const body = JSON.stringify({ id, event, sentAt: new Date().toISOString(), jwe });
  const t = Math.floor(Date.now() / 1000);
  return {
    body,
    signature:
      "t=" +
      t +
      ",v1=" +
      createHmac("sha256", secret)
        .update(t + "." + body)
        .digest("hex"),
  };
}

let cuate: { server: Server; url: string };
let gateway: { server: Server; url: string };
let recorded: Recorded[];
let changes: Array<Record<string, unknown>>;

beforeEach(async () => {
  installIMessageStateRuntimeForTest();
  recorded = [];
  changes = [];
  cuate = await listen(async (req, res) => {
    const call: Recorded = {
      method: req.method ?? "",
      path: req.url ?? "",
      auth: req.headers.authorization,
      body: await readJson(req),
    };
    recorded.push(call);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (call.auth !== "Bearer " + TOKEN) {
      return json(401, { error: { code: "unauthorized", message: "no" } });
    }
    if (call.path === "/api/v1/info") {
      return json(200, { product: "Cuate", apiVersion: 1, serverVersion: "test", sending: true });
    }
    if (call.path.startsWith("/api/v1/chats?")) {
      return json(200, {
        chats: [
          {
            id: "7",
            name: "Avery Quinn",
            isGroup: false,
            service: "iMessage",
            participants: [AVERY],
          },
        ],
      });
    }
    if (call.path.startsWith("/api/v1/changes")) {
      return json(
        200,
        changes.shift() ?? {
          cursor: "v1.idle",
          more: false,
          messages: [],
          reactions: [],
          unsent: [],
          reads: [],
        },
      );
    }
    if (call.method === "POST" && call.path === "/api/v1/chats/7/messages") {
      return json(200, {
        status: "sent",
        clientKey: (call.body as { clientKey: string }).clientKey,
        messageId: "GUID-OUT-1",
      });
    }
    return json(200, { chatId: "7", typing: true, unread: 0 });
  });
  gateway = await listen(async (req, res) => {
    const route = routes.get(new URL(req.url ?? "/", "http://x").pathname);
    if (!route) {
      res.statusCode = 404;
      res.end();
      return;
    }
    await route.handler(req, res);
  });
});

afterEach(async () => {
  await Promise.all(
    [cuate, gateway].map(
      ({ server }) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  const state = await import("openclaw/plugin-sdk/plugin-state-test-runtime");
  state.closeOpenClawStateDatabaseForTest();
});

function config(): OpenClawConfig {
  return {
    channels: {
      imessage: {
        transport: "cuate",
        dmPolicy: "open",
        allowFrom: ["*"],
        cuate: {
          url: cuate.url,
          tokenRef: TOKEN,
          hook: { secretRef: SECRET, keyRef: KID + " " + KEY.toString("base64url") },
        },
      },
    },
  } as OpenClawConfig;
}

async function startMonitor(dispatched: IMessagePayload[]) {
  const abort = new AbortController();
  const ingress = createIMessageDurableIngress({
    accountId: "default",
    runtime: { log: () => {}, error: () => {} },
    dispatch: (msg) => {
      dispatched.push(msg);
      return { kind: "completed" };
    },
  });
  const cfg = config();
  const running = runCuateMonitor({
    accountId: "default",
    cuate: resolveCuateAccount({ accountId: "default", config: cfg.channels!.imessage! as never }),
    ingress,
    scheduler: createTestPluginServiceScheduler(),
    runtime: createNonExitingRuntime(),
    abortSignal: abort.signal,
  });
  await vi.waitFor(() => expect(routes.has(CUATE_HOOK_PATH)).toBe(true));
  return {
    stop: async () => {
      abort.abort();
      await running;
    },
  };
}

async function postHook(delivery: { body: string; signature: string }) {
  const response = await fetch(gateway.url + CUATE_HOOK_PATH, {
    method: "POST",
    headers: { "content-type": "application/json", "x-webhook-signature": delivery.signature },
    body: delivery.body,
  });
  return response.status;
}

describe("Cuate transport end to end, with a stand-in Cuate server", () => {
  it("receives signed hooks, drops replays and forgeries, catches up after downtime and sends back", async () => {
    const dispatched: IMessagePayload[] = [];
    changes.push({
      cursor: "v1.head",
      reset: true,
      more: false,
      messages: [],
      reactions: [],
      unsent: [],
      reads: [],
    });
    const first = await startMonitor(dispatched);

    const hello = hookDelivery("dlv-1", "message.new", {
      message: message("GUID-1", "hello from Avery"),
    });
    expect(await postHook(hello)).toBe(200);
    expect(await postHook(hello)).toBe(200);
    expect(
      await postHook(
        hookDelivery(
          "dlv-2",
          "message.new",
          { message: message("GUID-X", "forged") },
          "wrong-secret",
        ),
      ),
    ).toBe(401);
    await vi.waitFor(() => expect(dispatched.map((m) => m.guid)).toEqual(["GUID-1"]));
    expect(dispatched[0]).toMatchObject({
      chat_id: 7,
      sender: AVERY,
      service: "iMessage",
      is_from_me: false,
      text: "hello from Avery",
    });
    await first.stop();
    expect(routes.has(CUATE_HOOK_PATH)).toBe(false);

    changes.push({
      cursor: "v1.after",
      more: false,
      messages: [
        message("GUID-1", "hello from Avery"),
        message("GUID-2", "sent while you were down"),
      ],
      reactions: [],
      unsent: [],
      reads: [],
    });
    const second = await startMonitor(dispatched);
    await vi.waitFor(() => expect(dispatched.map((m) => m.guid)).toEqual(["GUID-1", "GUID-2"]));
    const catchUpCalls = recorded
      .filter((c) => c.path.startsWith("/api/v1/changes"))
      .map((c) => c.path);
    expect(catchUpCalls).toEqual([
      "/api/v1/changes?limit=200",
      "/api/v1/changes?since=v1.head&limit=200",
    ]);
    await second.stop();

    const cfg = config();
    const sent = await sendMessageIMessage("chat_id:7", "on my way", { config: cfg });
    await sendIMessageTyping("chat_id:7", true, { cfg });
    await markIMessageChatRead("chat_id:7", { cfg });
    expect(sent.guid).toBe("GUID-OUT-1");
    const outbound = recorded.filter((c) => c.path.startsWith("/api/v1/chats/7"));
    expect(outbound.map((c) => [c.method, c.path, c.auth])).toEqual([
      ["POST", "/api/v1/chats/7/messages", "Bearer " + TOKEN],
      ["POST", "/api/v1/chats/7/typing", "Bearer " + TOKEN],
      ["POST", "/api/v1/chats/7/read", "Bearer " + TOKEN],
    ]);
    expect(outbound[0]?.body).toMatchObject({ text: "on my way" });
  });
});
