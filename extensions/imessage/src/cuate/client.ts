import { randomUUID } from "node:crypto";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { normalizeIMessageHandle, parseIMessageTarget } from "../targets.js";
import type { CuateChat } from "./map.js";

const CUATE_TIMEOUT_MS = 30_000;
const CUATE_CHANGES_PAGE = 200;
const CUATE_CHATS_PAGE = 500;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export type CuateChangeList = {
  cursor: string;
  reset?: boolean;
  more: boolean;
  messages: unknown[];
  reactions: unknown[];
  unsent?: unknown[];
  reads?: unknown[];
};

export type CuateSendResult = {
  status: string;
  clientKey: string;
  messageId?: string;
  duplicate?: boolean;
};

export type CuateInfo = {
  product: string;
  apiVersion: number;
  serverVersion: string;
  sending: boolean;
};

export class CuateRequestError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(route: string, status: number, code: string, detail: string) {
    super(`Cuate ${route} failed (${status} ${code})${detail ? `: ${detail}` : ""}`);
    this.name = "CuateRequestError";
    this.status = status;
    this.code = code;
  }
}

export type CuateClient = ReturnType<typeof createCuateClient>;

function cuateBaseUrl(url: string): URL {
  const base = new URL(url.endsWith("/") ? url : `${url}/`);
  if (
    base.protocol !== "https:" &&
    !(base.protocol === "http:" && LOOPBACK_HOSTS.has(base.hostname))
  ) {
    throw new Error("Cuate server URL must be https (plain http is allowed for loopback only).");
  }
  if (base.username || base.password || base.search || base.hash) {
    throw new Error(
      "Cuate server URL must be a bare base URL without credentials, query or fragment.",
    );
  }
  return base;
}

function segment(value: string): string {
  return encodeURIComponent(value);
}

export function createCuateClient(params: { url: string; token: string; timeoutMs?: number }) {
  const base = cuateBaseUrl(params.url);
  const timeoutMs = params.timeoutMs ?? CUATE_TIMEOUT_MS;

  async function request<T>(
    route: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const url = new URL(path, base);
    const { response, release } = await fetchWithSsrFGuard({
      url: url.toString(),
      init: {
        method,
        headers: {
          authorization: `Bearer ${params.token}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      auditContext: "imessage-cuate",
      policy: {
        allowedHostnames: [base.hostname.replace(/^\[|\]$/g, "")],
        allowPrivateNetwork: true,
      },
      requireHttps: base.protocol === "https:",
      timeoutMs,
    });
    let status: number;
    let text: string;
    try {
      status = response.status;
      text = await response.text();
    } finally {
      await release();
    }
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = undefined;
    }
    if (status < 200 || status >= 300) {
      const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : {};
      throw new CuateRequestError(
        route,
        status,
        typeof error.code === "string" ? error.code : "http_error",
        typeof error.message === "string" ? error.message : "",
      );
    }
    if (!isRecord(parsed)) {
      throw new CuateRequestError(
        route,
        status,
        "bad_response",
        "the server answered with no JSON object",
      );
    }
    return parsed as T;
  }

  return {
    info: () => request<CuateInfo>("info", "GET", "api/v1/info"),
    chats: async (): Promise<CuateChat[]> => {
      const list = await request<{ chats?: unknown }>(
        "chats",
        "GET",
        `api/v1/chats?limit=${CUATE_CHATS_PAGE}`,
      );
      return Array.isArray(list.chats) ? (list.chats as CuateChat[]) : [];
    },
    changes: (since: string | null) =>
      request<CuateChangeList>(
        "changes",
        "GET",
        `api/v1/changes?${since ? `since=${encodeURIComponent(since)}&` : ""}limit=${CUATE_CHANGES_PAGE}`,
      ),
    send: (
      chatId: string,
      body: { text?: string; file?: string; replyTo?: string; voice?: boolean },
    ) =>
      request<CuateSendResult>("send", "POST", `api/v1/chats/${segment(chatId)}/messages`, {
        ...body,
        clientKey: randomUUID(),
      }),
    upload: (body: { name: string; mime?: string; data: string }) =>
      request<{ id: string }>("upload", "POST", "api/v1/attachments", body),
    typing: async (chatId: string, typing: boolean) => {
      await request("typing", "POST", `api/v1/chats/${segment(chatId)}/typing`, { typing });
    },
    read: async (chatId: string) => {
      await request("read", "POST", `api/v1/chats/${segment(chatId)}/read`);
    },
    react: (chatId: string, messageId: string, body: { emoji: string; remove?: boolean }) =>
      request<{ status: string }>(
        "react",
        "POST",
        `api/v1/chats/${segment(chatId)}/messages/${segment(messageId)}/reactions`,
        body,
      ),
    edit: (chatId: string, messageId: string, text: string) =>
      request<{ status: string; messageId: string }>(
        "edit",
        "PUT",
        `api/v1/chats/${segment(chatId)}/messages/${segment(messageId)}/text`,
        { text },
      ),
  };
}

const SERVICE_NAMES: Record<string, string> = { imessage: "iMessage", sms: "SMS", rcs: "RCS" };

export async function resolveCuateChatId(
  target: string,
  client: Pick<CuateClient, "chats">,
): Promise<string> {
  const parsed = parseIMessageTarget(target);
  if (parsed.kind === "chat_id") {
    return String(parsed.chatId);
  }
  if (parsed.kind !== "handle") {
    throw new Error(
      `Cuate transport addresses chats by chat_id or handle; ${parsed.kind} targets are not supported.`,
    );
  }
  const handle = normalizeIMessageHandle(parsed.to);
  const service = parsed.service === "auto" ? undefined : SERVICE_NAMES[parsed.service];
  const direct = (await client.chats()).filter(
    (chat) =>
      !chat.isGroup &&
      chat.participants.length === 1 &&
      normalizeIMessageHandle(chat.participants[0] ?? "") === handle,
  );
  const match =
    (service ? direct.find((chat) => chat.service === service) : undefined) ?? direct[0];
  if (!match) {
    throw new Error(
      "Cuate has no direct chat with that handle; it opens new conversations only from an existing chat.",
    );
  }
  return match.id;
}
