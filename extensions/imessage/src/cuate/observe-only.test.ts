import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import type { registerPluginHttpRoute as RegisterRoute } from "openclaw/plugin-sdk/webhook-ingress";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markIMessageChatRead, sendIMessageTyping } from "../chat.js";
import { monitorIMessageProvider } from "../monitor/monitor-provider.js";
import {
  bySender,
  expectedObservations,
  GUEST,
  OBSERVE_ONLY_CASES,
  observedDecisions,
  observeOnlyConfig,
  OWNER,
  STRANGER,
  UNBOUND,
} from "../monitor/observe-only.test-support.js";
import { sendMessageIMessage } from "../send.js";
import { installIMessageStateRuntimeForTest } from "../test-support/runtime.js";
import { CUATE_HOOK_PATH } from "./route.js";

const routes = vi.hoisted(
  () => new Map<string, { handler: (req: IncomingMessage, res: unknown) => Promise<unknown> }>(),
);
const runChannelInboundEvent = vi.hoisted(() =>
  vi.fn(async () => ({ admission: { kind: "handled", reason: "test" }, dispatched: false })),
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
vi.mock("openclaw/plugin-sdk/channel-inbound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/channel-inbound")>()),
  runChannelInboundEvent,
}));

const TOKEN = "agent-token-fixture";
const SECRET = "hook-secret-fixture";
const KEY = randomBytes(32);
const KID = "kfixture";

type Recorded = { method: string; path: string };

function listen(
  handler: (req: IncomingMessage, res: import("node:http").ServerResponse) => Promise<void>,
) {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  return new Promise<{ server: Server; url: string }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, url: "http://127.0.0.1:" + (server.address() as AddressInfo).port });
    });
  });
}

function hookDelivery(id: string, event: string, data: unknown) {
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
  const v1 = createHmac("sha256", SECRET)
    .update(t + "." + body)
    .digest("hex");
  return { body, signature: "t=" + t + ",v1=" + v1 };
}

function cuateMessage(index: number) {
  const { row } = OBSERVE_ONLY_CASES[index]!;
  return {
    id: `GUID-OBSERVE-${index}`,
    chatId: String(index + 1),
    fromMe: row.fromMe === true,
    sender: row.fromMe ? null : row.sender,
    text: row.text,
    sentAt: new Date().toISOString(),
    attachments: [],
    payloads: 0,
    reactions: [],
    service: row.service,
    destination: OWNER,
  };
}

let cuate: { server: Server; url: string };
let gateway: { server: Server; url: string };
let recorded: Recorded[];

beforeEach(async () => {
  installIMessageStateRuntimeForTest();
  runChannelInboundEvent.mockClear();
  recorded = [];
  cuate = await listen(async (req, res) => {
    recorded.push({ method: req.method ?? "", path: req.url ?? "" });
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== "Bearer " + TOKEN) {
      return json(401, { error: { code: "unauthorized", message: "no" } });
    }
    const path = req.url ?? "";
    if (path === "/api/v1/info") {
      return json(200, { product: "Cuate", apiVersion: 1, serverVersion: "test", sending: true });
    }
    if (path.startsWith("/api/v1/chats?")) {
      return json(200, {
        chats: OBSERVE_ONLY_CASES.map(({ row }, index) => ({
          id: String(index + 1),
          name: row.sender,
          isGroup: false,
          service: row.service,
          participants: [row.sender],
        })),
      });
    }
    if (path.startsWith("/api/v1/changes")) {
      return json(200, {
        cursor: "v1.idle",
        reset: true,
        more: false,
        messages: [],
        reactions: [],
        unsent: [],
        reads: [],
      });
    }
    return json(200, {
      status: "sent",
      messageId: "GUID-OUT",
      chatId: "1",
      typing: true,
      unread: 0,
    });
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

describe("observe-only on the Cuate transport, with a stand-in Cuate server", () => {
  it("decides every gate as live, logs one line per message, and dispatches and sends nothing", async () => {
    const cfg = observeOnlyConfig({
      transport: "cuate",
      cuate: {
        url: cuate.url,
        tokenRef: TOKEN,
        hook: { secretRef: SECRET, keyRef: KID + " " + KEY.toString("base64url") },
      },
    });
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
    const channelRuntime = createPluginRuntimeMock().channel;
    const abort = new AbortController();
    const running = monitorIMessageProvider({
      channelRuntime,
      scheduler: createTestPluginServiceScheduler(),
      config: cfg,
      runtime,
      abortSignal: abort.signal,
    });
    await vi.waitFor(() => expect(routes.has(CUATE_HOOK_PATH)).toBe(true), { timeout: 10_000 });

    for (const [index] of OBSERVE_ONLY_CASES.entries()) {
      const delivery = hookDelivery(`dlv-${index}`, "message.new", {
        message: cuateMessage(index),
      });
      const response = await fetch(gateway.url + CUATE_HOOK_PATH, {
        method: "POST",
        headers: { "content-type": "application/json", "x-webhook-signature": delivery.signature },
        body: delivery.body,
      });
      expect(response.status).toBe(200);
    }
    const lines = () => runtime.log.mock.calls.map((c) => String(c[0]));
    await vi.waitFor(
      () => expect(observedDecisions(lines())).toHaveLength(OBSERVE_ONLY_CASES.length),
      { timeout: 10_000 },
    );
    abort.abort();
    await running;

    expect(observedDecisions(lines()).toSorted(bySender)).toMatchObject(
      expectedObservations().toSorted(bySender),
    );
    for (const handle of [OWNER, GUEST, UNBOUND, STRANGER]) {
      expect(lines().filter((line) => line.includes(handle))).toEqual([]);
    }
    expect(runChannelInboundEvent).not.toHaveBeenCalled();
    expect(channelRuntime.runtimeContexts.register).not.toHaveBeenCalled();
    expect(recorded.filter((call) => call.method !== "GET")).toEqual([]);
    expect(runtime.error).not.toHaveBeenCalled();

    await expect(sendMessageIMessage("chat_id:1", "on my way", { config: cfg })).rejects.toThrow(
      /observe-only/,
    );
    await expect(sendIMessageTyping("chat_id:1", true, { cfg })).rejects.toThrow(/observe-only/);
    await expect(markIMessageChatRead("chat_id:1", { cfg })).rejects.toThrow(/observe-only/);
    expect(recorded.filter((call) => call.method !== "GET")).toEqual([]);
  });
});
