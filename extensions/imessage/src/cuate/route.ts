import type { IncomingMessage, ServerResponse } from "node:http";
import {
  readRequestBodyWithLimit,
  registerPluginHttpRoute,
  resolveRequestClientIp,
} from "openclaw/plugin-sdk/webhook-ingress";
import { createCuateHookReceiver, type CuateHookAccount } from "./source.js";

export const CUATE_HOOK_PATH = "/webhooks/imessage/cuate";
const CUATE_HOOK_MAX_BYTES = 1024 * 1024;
const CUATE_HOOK_BODY_TIMEOUT_MS = 15_000;

const receiver = createCuateHookReceiver();
let unregisterRoute: (() => void) | undefined;

function isTailnetOrLoopback(ip: string | undefined): boolean {
  if (!ip) {
    return false;
  }
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (v4 === "127.0.0.1" || v4 === "::1") {
    return true;
  }
  const octets = v4.split(".").map(Number);
  if (octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    return octets[0] === 100 && (octets[1] ?? 0) >= 64 && (octets[1] ?? 0) <= 127;
  }
  return v4.toLowerCase().startsWith("fd7a:115c:a1e0:");
}

function reply(res: ServerResponse, status: number, reason: string): true {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ ok: status === 200, reason }));
  return true;
}

export async function handleCuateHookHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<true> {
  if (req.method !== "POST") {
    return reply(res, 405, "POST only");
  }
  if (!isTailnetOrLoopback(resolveRequestClientIp(req))) {
    return reply(res, 403, "tailnet only");
  }
  let body: string;
  try {
    body = await readRequestBodyWithLimit(req, {
      maxBytes: CUATE_HOOK_MAX_BYTES,
      timeoutMs: CUATE_HOOK_BODY_TIMEOUT_MS,
    });
  } catch {
    return reply(res, 413, "body too large or unreadable");
  }
  const header = req.headers["x-webhook-signature"];
  const result = await receiver.handle({
    header: Array.isArray(header) ? header.join(",") : header,
    body,
  });
  return reply(res, result.status, result.reason);
}

export function registerCuateHookAccount(
  account: CuateHookAccount,
  log?: (message: string) => void,
): () => void {
  const unregisterAccount = receiver.register(account);
  if (!unregisterRoute) {
    try {
      unregisterRoute = registerPluginHttpRoute({
        path: CUATE_HOOK_PATH,
        auth: "plugin",
        pluginId: "imessage",
        source: "cuate-hooks",
        throwOnFailure: true,
        ...(log ? { log } : {}),
        handler: handleCuateHookHttpRequest,
      });
    } catch (error) {
      unregisterAccount();
      throw error;
    }
  }
  return () => {
    unregisterAccount();
    if (receiver.size() === 0) {
      unregisterRoute?.();
      unregisterRoute = undefined;
    }
  };
}
