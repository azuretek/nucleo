// Native push for shells whose web view has no Web Push, such as an iPhone or Android app. The phone
// makes a 32-byte key and gets a Firebase push token; the Gateway registers the token with a push relay,
// which answers a ticket that lets this Gateway send to that phone and no other. Each alert is sealed
// with AES-256-GCM under the phone's key, so the relay, Firebase, Apple and Google carry only the token,
// the ticket and bytes they cannot read. The relay contract is a POST of `{ token, platform }` to
// `/register` answering `{ ticket }`, and of `{ token, ticket, sealed }` to `/send`; 410 means the
// phone is gone. A clear notice adds `kind: "clear"` to the send, so a relay can deliver it as a
// background push rather than an alert; it is sent only to a shell that accepts clears.
import { createCipheriv, randomBytes } from "node:crypto";
import path from "node:path";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readResponseWithLimit } from "./http-body.js";
import { createAsyncLock, readJsonIfExists, writeJson } from "./json-files.js";
import { truncateGraphemes } from "./notification-text.js";

export const NATIVE_PUSH_PLATFORMS = ["ios", "android"] as const;
export type NativePushPlatform = (typeof NATIVE_PUSH_PLATFORMS)[number];

/**
 * The relay a Gateway uses unless `gateway.push.native.relayUrl` names another; `null` there
 * switches native push off. It is the relay the shells' release builds are registered with.
 */
export const DEFAULT_NATIVE_PUSH_RELAY_URL =
  "https://us-central1-cuate-push.cloudfunctions.net/relay";

const RELAY_TIMEOUT_MS = 10_000;
const RELAY_MAX_RESPONSE_BYTES = 16 * 1024;
const TOKEN_PATTERN = /^[\w:.-]{1,4096}$/u;
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const TICKET_MAX = 128;
/** The relay refuses sealed bytes past 3000 base64url characters; plaintext stays well under. */
export const NATIVE_PUSH_SEALED_MAX = 3000;
const TITLE_MAX = 160;
const SUBTITLE_MAX = 80;
const BODY_MAX = 600;

/** One paired device's registration. The key is a secret shared only with that phone. */
export type NativePushRegistration = {
  deviceId: string;
  userProfileId: string | null;
  platform: NativePushPlatform;
  token: string;
  key: string;
  ticket: string;
  relayUrl: string;
  registeredAtMs: number;
  /** Notices beyond an alert the shell handles; absent for a shell that handles alerts only. */
  accepts?: NativePushNoticeKind[];
  /** The app that registered, as it names itself; absent for a shell that names none. */
  client?: NativePushClient;
};

/** The app behind a registration: its client id, its product name and its version. */
export type NativePushClient = {
  id: string;
  product: string;
  version: string;
};

const CLIENT_TEXT_MAX = 64;

function clientText(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed && trimmed.length <= CLIENT_TEXT_MAX ? trimmed : undefined;
}

/** The app a shell named, or undefined when it named none or named it in another shape. */
export function readNativePushClient(value: unknown): NativePushClient | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const id = clientText(value.id);
  const product = clientText(value.product);
  const version = clientText(value.version);
  return id && product && version ? { id, product, version } : undefined;
}

/** A notice other than an alert: `clear` removes a thread's delivered notifications. */
export const NATIVE_PUSH_NOTICE_KINDS = ["clear"] as const;
export type NativePushNoticeKind = (typeof NATIVE_PUSH_NOTICE_KINDS)[number];

/** How strongly an alert may interrupt, by iOS's interruption level names. */
export type NativePushInterruption = "time-sensitive" | "active";

/**
 * What a phone opens and shows: plain copy, and the Control UI path a tap opens. `subtitle`,
 * `thread` and `interruption` are optional and were added within version 1, so an app that
 * does not read them still shows the title and body.
 */
export type NativePushNotice = {
  v: 1;
  category: string;
  title: string;
  /** The agent, when it is not the Gateway's default agent; iOS shows it under the title. */
  subtitle?: string;
  body: string;
  tag: string;
  path: string;
  sessionKey?: string;
  /**
   * The alert's thread: its session key, or its category when it is about no one session. A new
   * alert in a thread replaces the one shown before it, and a clear notice names the thread.
   */
  thread?: string;
  /** `time-sensitive` for approvals and questions, which block work; `active` otherwise. */
  interruption?: NativePushInterruption;
  at?: number;
};

/**
 * Removes a thread's delivered notifications, because its session is now viewed. It has no copy
 * and is never shown; only a shell whose registration accepts `clear` is sent one, because an
 * older shell cannot open a notice without a title and would show the relay's placeholder.
 */
export type NativePushClearNotice = {
  v: 1;
  kind: "clear";
  thread: string;
};

export function isNativePushToken(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

export function isNativePushKey(value: string): boolean {
  return KEY_PATTERN.test(value) && Buffer.from(value, "base64url").length === 32;
}

export function isNativePushPlatform(value: string): value is NativePushPlatform {
  return (NATIVE_PUSH_PLATFORMS as readonly string[]).includes(value);
}

/** The configured relay, the default when unset, or null when native push is switched off. */
export function resolveNativePushRelayUrl(cfg: OpenClawConfig): string | null {
  const configured = cfg.gateway?.push?.native?.relayUrl;
  if (configured === null) {
    return null;
  }
  const value = (configured ?? DEFAULT_NATIVE_PUSH_RELAY_URL).trim().replace(/\/+$/u, "");
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? value : null;
  } catch {
    return null;
  }
}

/** The notice a phone shows, bounded so the sealed form always fits the relay's limit. */
export function nativePushNotice(params: Omit<NativePushNotice, "v">): NativePushNotice {
  return {
    v: 1,
    category: params.category,
    title: truncateGraphemes(params.title, TITLE_MAX),
    ...(params.subtitle ? { subtitle: truncateGraphemes(params.subtitle, SUBTITLE_MAX) } : {}),
    body: truncateGraphemes(params.body, BODY_MAX),
    tag: params.tag,
    path: params.path,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    ...(params.thread ? { thread: params.thread } : {}),
    ...(params.interruption ? { interruption: params.interruption } : {}),
    ...(params.at !== undefined ? { at: params.at } : {}),
  };
}

/** The notice that clears a thread's delivered notifications. */
export function nativePushClearNotice(thread: string): NativePushClearNotice {
  return { v: 1, kind: "clear", thread };
}

/**
 * The sealed form the phone opens with its key: base64url of a 12-byte nonce, the ciphertext and
 * the 16-byte tag, which is CryptoKit's combined AES-GCM form.
 */
export function sealNativePushNotice(
  key: string,
  notice: NativePushNotice | NativePushClearNotice,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "base64url"), iv);
  const sealed = Buffer.concat([cipher.update(JSON.stringify(notice), "utf8"), cipher.final()]);
  return Buffer.concat([iv, sealed, cipher.getAuthTag()]).toString("base64url");
}

export type NativePushRelayFetch = (url: string, init: RequestInit) => Promise<Response>;

async function callRelay(
  relayUrl: string,
  route: "/register" | "/send",
  body: Record<string, unknown>,
  fetchImpl: NativePushRelayFetch,
): Promise<{ status: number; data: unknown }> {
  const response = await fetchImpl(`${relayUrl}${route}`, {
    method: "POST",
    // Tickets are scoped to the configured relay; never follow it elsewhere.
    redirect: "manual",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
  });
  let data: unknown;
  try {
    const buffer = await readResponseWithLimit(response, RELAY_MAX_RESPONSE_BYTES);
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

export type NativePushRelayRegisterResult =
  | { ok: true; ticket: string }
  | { ok: false; reason: "token-gone" | "relay-refused" | "relay-unreachable"; detail?: string };

/** Asks the relay for this token's ticket; the relay checks the token reaches a phone first. */
export async function registerNativePushWithRelay(params: {
  relayUrl: string;
  token: string;
  platform: NativePushPlatform;
  fetchImpl?: NativePushRelayFetch;
}): Promise<NativePushRelayRegisterResult> {
  let out: { status: number; data: unknown };
  try {
    out = await callRelay(
      params.relayUrl,
      "/register",
      { token: params.token, platform: params.platform },
      params.fetchImpl ?? fetch,
    );
  } catch (error) {
    return { ok: false, reason: "relay-unreachable", detail: formatErrorMessage(error) };
  }
  if (out.status === 410) {
    return { ok: false, reason: "token-gone" };
  }
  const ticket = isRecord(out.data) ? out.data.ticket : undefined;
  if (
    out.status !== 200 ||
    typeof ticket !== "string" ||
    ticket.length === 0 ||
    ticket.length > TICKET_MAX
  ) {
    return { ok: false, reason: "relay-refused", detail: `status ${out.status}` };
  }
  return { ok: true, ticket };
}

export type NativePushSendResult = "sent" | "gone" | "failed";

/** Hands the relay one sealed notice for one phone. */
export async function sendNativePushThroughRelay(params: {
  registration: Pick<NativePushRegistration, "relayUrl" | "token" | "ticket">;
  sealed: string;
  /** A clear notice, which a relay may deliver as a background push. */
  kind?: NativePushNoticeKind;
  fetchImpl?: NativePushRelayFetch;
}): Promise<{ result: NativePushSendResult; status?: number; detail?: string }> {
  try {
    const out = await callRelay(
      params.registration.relayUrl,
      "/send",
      {
        token: params.registration.token,
        ticket: params.registration.ticket,
        sealed: params.sealed,
        ...(params.kind ? { kind: params.kind } : {}),
      },
      params.fetchImpl ?? fetch,
    );
    if (out.status === 200) {
      return { result: "sent", status: out.status };
    }
    // A ticket the relay no longer honours cannot reach the phone either.
    if (out.status === 410 || out.status === 403) {
      return { result: "gone", status: out.status };
    }
    return { result: "failed", status: out.status };
  } catch (error) {
    return { result: "failed", detail: formatErrorMessage(error) };
  }
}

type NativePushStoreFile = {
  version: 1;
  registrations: Record<string, NativePushRegistration>;
};

const storeLock = createAsyncLock();

function storePath(baseDir?: string): string {
  return path.join(baseDir ?? resolveStateDir(), "push", "native-registrations.json");
}

function readRegistration(value: unknown): NativePushRegistration | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const {
    deviceId,
    userProfileId,
    platform,
    token,
    key,
    ticket,
    relayUrl,
    registeredAtMs,
    accepts,
    client,
  } = value;
  if (
    typeof deviceId !== "string" ||
    !deviceId ||
    (userProfileId !== null && typeof userProfileId !== "string") ||
    typeof platform !== "string" ||
    !isNativePushPlatform(platform) ||
    typeof token !== "string" ||
    !isNativePushToken(token) ||
    typeof key !== "string" ||
    !isNativePushKey(key) ||
    typeof ticket !== "string" ||
    typeof relayUrl !== "string" ||
    typeof registeredAtMs !== "number"
  ) {
    return undefined;
  }
  const kinds = Array.isArray(accepts)
    ? NATIVE_PUSH_NOTICE_KINDS.filter((kind) => accepts.includes(kind))
    : [];
  const named = readNativePushClient(client);
  return {
    deviceId,
    userProfileId,
    platform,
    token,
    key,
    ticket,
    relayUrl,
    registeredAtMs,
    ...(kinds.length > 0 ? { accepts: kinds } : {}),
    ...(named ? { client: named } : {}),
  };
}

async function readStore(baseDir?: string): Promise<Map<string, NativePushRegistration>> {
  const file = await readJsonIfExists<unknown>(storePath(baseDir));
  const registrations = new Map<string, NativePushRegistration>();
  const source = isRecord(file) && isRecord(file.registrations) ? file.registrations : {};
  for (const value of Object.values(source)) {
    const registration = readRegistration(value);
    if (registration) {
      registrations.set(registration.deviceId, registration);
    }
  }
  return registrations;
}

async function writeStore(
  registrations: Map<string, NativePushRegistration>,
  baseDir?: string,
): Promise<void> {
  const file: NativePushStoreFile = {
    version: 1,
    registrations: Object.fromEntries(registrations),
  };
  // The keys are secrets shared with each phone, so the file is the owner's alone.
  await writeJson(storePath(baseDir), file, { mode: 0o600, dirMode: 0o700, trailingNewline: true });
}

/** Every registration, one per paired device. */
export async function listNativePushRegistrations(
  baseDir?: string,
): Promise<NativePushRegistration[]> {
  return [...(await readStore(baseDir)).values()];
}

export async function loadNativePushRegistration(
  deviceId: string,
  baseDir?: string,
): Promise<NativePushRegistration | undefined> {
  return (await readStore(baseDir)).get(deviceId);
}

/** Stores the device's one registration, replacing any earlier one for that device. */
export async function upsertNativePushRegistration(
  registration: NativePushRegistration,
  baseDir?: string,
): Promise<void> {
  await storeLock(async () => {
    const registrations = await readStore(baseDir);
    registrations.set(registration.deviceId, registration);
    await writeStore(registrations, baseDir);
  });
}

/**
 * Forgets a device's registration. With `token`, only while it still names that token, so a
 * late "gone" from the relay never removes a registration the phone has since renewed.
 */
export async function deleteNativePushRegistration(
  deviceId: string,
  options: { token?: string; baseDir?: string } = {},
): Promise<boolean> {
  return await storeLock(async () => {
    const registrations = await readStore(options.baseDir);
    const current = registrations.get(deviceId);
    if (!current || (options.token !== undefined && current.token !== options.token)) {
      return false;
    }
    registrations.delete(deviceId);
    await writeStore(registrations, options.baseDir);
    return true;
  });
}
