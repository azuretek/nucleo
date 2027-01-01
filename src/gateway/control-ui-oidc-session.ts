import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { setLiveControlUiOidcGroups } from "./control-ui-oidc-groups.js";

/**
 * Gateway-issued sessions for people who signed in to the Control UI through
 * OpenID Connect. The browser holds only an opaque random token in an HttpOnly
 * cookie; the Gateway keeps its SHA-256 digest, so a leaked store cannot be
 * replayed. A session slides forward while it is used, never past an absolute
 * limit, and sign-out revokes it at once. Sessions live in this process, so a
 * Gateway restart signs everyone out, which is the safe direction to fail.
 */

export const CONTROL_UI_OIDC_SESSION_COOKIE = "openclaw_oidc_session";
/** Idle lifetime: a session unused this long expires. */
export const CONTROL_UI_OIDC_SESSION_IDLE_MS = 12 * 60 * 60_000;
/** Absolute lifetime from sign-in, however often the session is used. */
export const CONTROL_UI_OIDC_SESSION_MAX_MS = 7 * 24 * 60 * 60_000;
const MAX_SESSIONS = 10_000;
const TOKEN_BYTES = 32;

export type ControlUiOidcSession = {
  issuer: string;
  clientId: string;
  subject: string;
  email: string;
  /** Profile the sign-in resolved to; set when the session can carry claim groups. */
  profileId?: string;
  /**
   * Values of gateway.auth.oidc.rolesClaim read from this sign-in's ID token;
   * undefined when no roles claim is configured.
   */
  groups?: readonly string[];
  createdAt: number;
  expiresAt: number;
};

const sessions = new Map<string, ControlUiOidcSession>();

function digest(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

function isLive(key: string, session: ControlUiOidcSession): boolean {
  return sessions.get(key) === session && session.expiresAt > Date.now();
}

/**
 * Point the profile's claim groups at its most recent live session that carried
 * any, or clear them when none is left. Map iteration follows insertion order,
 * so the last match is the newest sign-in.
 */
function reindexProfileGroups(profileId: string): void {
  let latest: [string, ControlUiOidcSession] | undefined;
  for (const entry of sessions) {
    const [key, session] = entry;
    if (session.profileId === profileId && session.groups !== undefined && isLive(key, session)) {
      latest = entry;
    }
  }
  if (!latest) {
    setLiveControlUiOidcGroups(profileId, undefined);
    return;
  }
  const [key, session] = latest;
  setLiveControlUiOidcGroups(profileId, {
    groups: session.groups ?? [],
    isLive: () => isLive(key, session),
  });
}

function deleteSession(key: string): ControlUiOidcSession | undefined {
  const session = sessions.get(key);
  if (!session) {
    return undefined;
  }
  sessions.delete(key);
  if (session.profileId && session.groups !== undefined) {
    reindexProfileGroups(session.profileId);
  }
  return session;
}

function prune(now: number): void {
  for (const [key, session] of sessions) {
    if (session.expiresAt <= now) {
      deleteSession(key);
    }
  }
  // Oldest first: Map iteration follows insertion order.
  while (sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    deleteSession(oldest);
  }
}

export function resetControlUiOidcSessionsForTest(): void {
  const profiles = new Set<string>();
  for (const session of sessions.values()) {
    if (session.profileId) {
      profiles.add(session.profileId);
    }
  }
  sessions.clear();
  for (const profileId of profiles) {
    setLiveControlUiOidcGroups(profileId, undefined);
  }
}

/**
 * Issue a session for a verified identity; returns the token for the cookie.
 * With groups, they become the profile's claim groups until a newer sign-in
 * replaces them or this session ends.
 */
export function issueControlUiOidcSession(
  identity: Pick<
    ControlUiOidcSession,
    "issuer" | "clientId" | "subject" | "email" | "profileId" | "groups"
  >,
  now = Date.now(),
): { token: string; session: ControlUiOidcSession } {
  prune(now);
  const token = randomBytes(TOKEN_BYTES).toString("base64url");
  const session: ControlUiOidcSession = {
    issuer: identity.issuer,
    clientId: identity.clientId,
    subject: identity.subject,
    email: identity.email,
    ...(identity.profileId ? { profileId: identity.profileId } : {}),
    ...(identity.profileId && identity.groups
      ? { groups: Object.freeze([...identity.groups]) }
      : {}),
    createdAt: now,
    expiresAt: now + Math.min(CONTROL_UI_OIDC_SESSION_IDLE_MS, CONTROL_UI_OIDC_SESSION_MAX_MS),
  };
  const key = digest(token);
  sessions.set(key, session);
  if (session.profileId && session.groups) {
    setLiveControlUiOidcGroups(session.profileId, {
      groups: session.groups,
      isLive: () => isLive(key, session),
    });
  }
  return { token, session };
}

/**
 * Resolve a session token, refreshing its idle expiry. An unknown, revoked or
 * expired token, or one issued for a different provider than the one now
 * configured, resolves to undefined.
 */
export function resolveControlUiOidcSession(
  token: string | undefined,
  provider: { issuer: string; clientId: string },
  now = Date.now(),
): ControlUiOidcSession | undefined {
  if (!token) {
    return undefined;
  }
  const key = digest(token);
  const session = sessions.get(key);
  if (!session) {
    return undefined;
  }
  if (session.expiresAt <= now) {
    deleteSession(key);
    return undefined;
  }
  if (session.issuer !== provider.issuer || session.clientId !== provider.clientId) {
    deleteSession(key);
    return undefined;
  }
  session.expiresAt = Math.min(
    now + CONTROL_UI_OIDC_SESSION_IDLE_MS,
    session.createdAt + CONTROL_UI_OIDC_SESSION_MAX_MS,
  );
  return session;
}

/** Revoke one session; returns whether it existed. */
export function revokeControlUiOidcSession(token: string | undefined): boolean {
  return token ? deleteSession(digest(token)) !== undefined : false;
}

/** Revoke every session for one provider subject, such as after the account is removed. */
export function revokeControlUiOidcSessionsForSubject(issuer: string, subject: string): number {
  let revoked = 0;
  for (const [key, session] of sessions) {
    if (session.issuer === issuer && session.subject === subject) {
      deleteSession(key);
      revoked += 1;
    }
  }
  return revoked;
}

/** Read the session cookie by exact name; a repeated cookie is refused as ambiguous. */
export function readControlUiOidcSessionCookie(req: Pick<IncomingMessage, "headers"> | undefined) {
  const header = req?.headers.cookie;
  const raw = Array.isArray(header) ? header.join(";") : header;
  const values: string[] = [];
  for (const part of raw?.split(";") ?? []) {
    const index = part.indexOf("=");
    if (index <= 0) {
      continue;
    }
    if (part.slice(0, index).trim() === CONTROL_UI_OIDC_SESSION_COOKIE) {
      values.push(part.slice(index + 1).trim());
    }
  }
  if (values.length === 0) {
    return { present: false as const };
  }
  return {
    present: true as const,
    token: values.length === 1 ? values[0] || undefined : undefined,
  };
}

/** Set-Cookie value for a new session. */
export function serializeControlUiOidcSessionCookie(params: {
  token: string;
  path: string;
  maxAgeMs?: number;
}): string {
  const maxAge = Math.ceil((params.maxAgeMs ?? CONTROL_UI_OIDC_SESSION_MAX_MS) / 1000);
  return `${CONTROL_UI_OIDC_SESSION_COOKIE}=${params.token}; Path=${params.path}; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

/** Set-Cookie value that removes the session cookie on sign-out. */
export function serializeClearedControlUiOidcSessionCookie(path: string): string {
  return `${CONTROL_UI_OIDC_SESSION_COOKIE}=; Path=${path}; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}
