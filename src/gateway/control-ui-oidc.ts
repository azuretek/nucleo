import {
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify,
  type KeyObject,
} from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readResponseWithLimit } from "../infra/http-response-body.js";
import {
  readControlUiOidcRolesClaim,
  type ControlUiOidcRolesClaim,
  type ControlUiOidcRolesClaimResult,
} from "./control-ui-oidc-groups.js";

/**
 * Control UI sign-in through a standard OpenID Connect provider: the
 * authorization code flow with PKCE (S256), `state` and `nonce` checked, and the
 * ID token verified against the provider's published keys. The provider is
 * found through its discovery document, so any standard provider works.
 */

export type ControlUiOidcProviderConfig = {
  /** Exact issuer URL, for example https://accounts.google.com. */
  issuer: string;
  clientId: string;
  /** Resolved client secret; never a SecretRef here. */
  clientSecret: string;
  /** ID token claim holding groups or roles (gateway.auth.oidc.rolesClaim). */
  rolesClaim?: ControlUiOidcRolesClaim;
};

type ProviderMetadata = {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  fetchedAt: number;
};
type KeySet = { keys: Map<string, KeyObject>; fetchedAt: number };

const DISCOVERY_PATH = "/.well-known/openid-configuration";
const RESPONSE_MAX_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const METADATA_TTL_MS = 60 * 60_000;
const KEY_SET_TTL_MS = 10 * 60_000;
// At most one JWKS fetch per provider this often for an unknown kid, so a stream
// of forged tokens naming random key IDs cannot make the gateway hammer the provider.
const MIN_KEY_REFETCH_MS = 30_000;
const CLOCK_SKEW_SECONDS = 60;
/** How long a started sign-in may take before its state is forgotten. */
export const CONTROL_UI_OIDC_PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 1_000;

const metadataCache = new Map<string, ProviderMetadata>();
const keySetCache = new Map<string, KeySet>();
const lastKeyFetch = new Map<string, number>();

type PendingSignIn = {
  issuer: string;
  clientId: string;
  redirectUri: string;
  nonce: string;
  codeVerifier: string;
  returnTo: string;
  createdAt: number;
};
const pendingSignIns = new Map<string, PendingSignIn>();

/** Test hook: forget cached provider metadata, keys and started sign-ins. */
export function resetControlUiOidcStateForTest(): void {
  metadataCache.clear();
  keySetCache.clear();
  lastKeyFetch.clear();
  pendingSignIns.clear();
}

export class ControlUiOidcError extends Error {
  constructor(
    readonly reason: ControlUiOidcRefusal,
    message?: string,
  ) {
    super(message ?? reason);
    this.name = "ControlUiOidcError";
  }
}

export type ControlUiOidcRefusal =
  | "provider_unavailable"
  | "state_mismatch"
  | "code_exchange_failed"
  | "id_token_invalid"
  | "signature_invalid"
  | "issuer_mismatch"
  | "audience_mismatch"
  | "token_expired"
  | "nonce_mismatch"
  | "email_unverified";

async function fetchJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${response.status} from ${new URL(url).origin}`);
  }
  const body: unknown = JSON.parse(
    (await readResponseWithLimit(response, RESPONSE_MAX_BYTES)).toString("utf8"),
  );
  if (!isRecord(body)) {
    throw new Error(`Expected a JSON object from ${new URL(url).origin}`);
  }
  return body;
}

function requireHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  try {
    return new URL(value).protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
}

async function resolveProviderMetadata(issuer: string): Promise<ProviderMetadata> {
  const cached = metadataCache.get(issuer);
  if (cached && Date.now() - cached.fetchedAt < METADATA_TTL_MS) {
    return cached;
  }
  let body: Record<string, unknown>;
  try {
    body = await fetchJson(`${issuer.replace(/\/+$/u, "")}${DISCOVERY_PATH}`);
  } catch (error) {
    if (cached) {
      return cached;
    }
    throw new ControlUiOidcError("provider_unavailable", String(error));
  }
  const authorizationEndpoint = requireHttpsUrl(body.authorization_endpoint);
  const tokenEndpoint = requireHttpsUrl(body.token_endpoint);
  const jwksUri = requireHttpsUrl(body.jwks_uri);
  // OpenID Connect Discovery 1.0 section 4.3: the document's issuer must be the
  // one it was fetched for, or a different provider could vouch for this one.
  if (body.issuer !== issuer || !authorizationEndpoint || !tokenEndpoint || !jwksUri) {
    throw new ControlUiOidcError(
      "provider_unavailable",
      "OIDC discovery document does not describe the configured issuer",
    );
  }
  const metadata = { issuer, authorizationEndpoint, tokenEndpoint, jwksUri, fetchedAt: Date.now() };
  metadataCache.set(issuer, metadata);
  return metadata;
}

function importRsaKey(jwk: Record<string, unknown>): KeyObject | undefined {
  if (
    jwk.kty !== "RSA" ||
    (jwk.use !== undefined && jwk.use !== "sig") ||
    (jwk.alg !== undefined && jwk.alg !== "RS256") ||
    typeof jwk.n !== "string" ||
    !/^[\w-]+$/u.test(jwk.n) ||
    typeof jwk.e !== "string" ||
    !/^[\w-]+$/u.test(jwk.e)
  ) {
    return undefined;
  }
  try {
    const key = createPublicKey({ key: { kty: "RSA", n: jwk.n, e: jwk.e }, format: "jwk" });
    // RFC 7518 section 3.3: RS256 keys are at least 2048 bits.
    return (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048 ? key : undefined;
  } catch {
    return undefined;
  }
}

async function fetchKeySet(jwksUri: string): Promise<KeySet> {
  const body = await fetchJson(jwksUri);
  const keys = new Map<string, KeyObject>();
  for (const jwk of Array.isArray(body.keys) ? body.keys : []) {
    if (isRecord(jwk) && typeof jwk.kid === "string" && jwk.kid.length > 0) {
      const key = importRsaKey(jwk);
      if (key) {
        keys.set(jwk.kid, key);
      }
    }
  }
  if (keys.size === 0) {
    throw new Error("OIDC JWKS contained no usable RS256 keys");
  }
  return { keys, fetchedAt: Date.now() };
}

async function resolveSigningKey(jwksUri: string, kid: string): Promise<KeyObject | undefined> {
  const cached = keySetCache.get(jwksUri);
  const key = cached?.keys.get(kid);
  if (key && cached && Date.now() - cached.fetchedAt < KEY_SET_TTL_MS) {
    return key;
  }
  if (Date.now() - (lastKeyFetch.get(jwksUri) ?? -Infinity) < MIN_KEY_REFETCH_MS) {
    return key;
  }
  lastKeyFetch.set(jwksUri, Date.now());
  try {
    const fresh = await fetchKeySet(jwksUri);
    keySetCache.set(jwksUri, fresh);
    return fresh.keys.get(kid);
  } catch (error) {
    if (key) {
      return key;
    }
    throw new ControlUiOidcError("provider_unavailable", String(error));
  }
}

function decodeSegment(segment: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function sameString(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type VerifiedControlUiOidcIdentity = {
  issuer: string;
  subject: string;
  /** Lowercased verified email address. */
  email: string;
  /** The configured roles claim, read after every other check passed; absent without one. */
  rolesClaim?: ControlUiOidcRolesClaimResult;
};

/**
 * Verify an ID token from the token endpoint: RS256 signature against the
 * provider's JWKS, then `iss`, `aud` (and `azp` when several audiences are
 * named), `exp`, `nbf`, `nonce` and `email_verified`. Throws a
 * ControlUiOidcError naming the first check that failed.
 */
export async function verifyControlUiOidcIdToken(params: {
  idToken: string;
  issuer: string;
  clientId: string;
  nonce: string;
  rolesClaim?: ControlUiOidcRolesClaim;
}): Promise<VerifiedControlUiOidcIdentity> {
  const [encodedHeader, encodedPayload, encodedSignature, ...extra] = params.idToken
    .trim()
    .split(".");
  if (!encodedHeader || !encodedPayload || !encodedSignature || extra.length > 0) {
    throw new ControlUiOidcError("id_token_invalid");
  }
  const header = decodeSegment(encodedHeader);
  const payload = decodeSegment(encodedPayload);
  // Pin the algorithm so "none" and HMAC key-confusion tokens never verify.
  if (!header || !payload || header.alg !== "RS256" || typeof header.kid !== "string") {
    throw new ControlUiOidcError("id_token_invalid");
  }
  const metadata = await resolveProviderMetadata(params.issuer);
  const key = await resolveSigningKey(metadata.jwksUri, header.kid);
  if (
    !key ||
    !verify(
      "RSA-SHA256",
      Buffer.from(`${encodedHeader}.${encodedPayload}`),
      key,
      Buffer.from(encodedSignature, "base64url"),
    )
  ) {
    throw new ControlUiOidcError("signature_invalid");
  }
  if (payload.iss !== params.issuer) {
    throw new ControlUiOidcError("issuer_mismatch");
  }
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (
    !audiences.includes(params.clientId) ||
    ((audiences.length > 1 || payload.azp !== undefined) && payload.azp !== params.clientId)
  ) {
    throw new ControlUiOidcError("audience_mismatch");
  }
  const now = Date.now() / 1000;
  if (
    typeof payload.exp !== "number" ||
    payload.exp + CLOCK_SKEW_SECONDS <= now ||
    (typeof payload.nbf === "number" && payload.nbf - CLOCK_SKEW_SECONDS > now)
  ) {
    throw new ControlUiOidcError("token_expired");
  }
  if (typeof payload.nonce !== "string" || !sameString(payload.nonce, params.nonce)) {
    throw new ControlUiOidcError("nonce_mismatch");
  }
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  // Only a literal true counts: some providers send the string "true", which
  // is not the boolean the specification requires, and refusing is the safe reading.
  if (!email || payload.email_verified !== true) {
    throw new ControlUiOidcError("email_unverified");
  }
  if (typeof payload.sub !== "string" || payload.sub.length === 0) {
    throw new ControlUiOidcError("id_token_invalid");
  }
  return {
    issuer: params.issuer,
    subject: payload.sub,
    email,
    ...(params.rolesClaim === undefined
      ? {}
      : { rolesClaim: readControlUiOidcRolesClaim(payload, params.rolesClaim) }),
  };
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

function prunePending(now: number): void {
  for (const [state, pending] of pendingSignIns) {
    if (now - pending.createdAt >= CONTROL_UI_OIDC_PENDING_TTL_MS) {
      pendingSignIns.delete(state);
    }
  }
  // Insertion order is age order, so the oldest go first when the map is full.
  while (pendingSignIns.size >= MAX_PENDING) {
    const oldest = pendingSignIns.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    pendingSignIns.delete(oldest);
  }
}

/**
 * Start a sign-in: remember a fresh state, nonce and PKCE verifier, and return
 * the provider URL the browser is sent to.
 */
export async function beginControlUiOidcSignIn(params: {
  provider: ControlUiOidcProviderConfig;
  redirectUri: string;
  returnTo: string;
}): Promise<{ authorizationUrl: string; state: string }> {
  const metadata = await resolveProviderMetadata(params.provider.issuer);
  const now = Date.now();
  prunePending(now);
  const state = randomToken();
  const nonce = randomToken();
  const codeVerifier = randomToken();
  pendingSignIns.set(state, {
    issuer: params.provider.issuer,
    clientId: params.provider.clientId,
    redirectUri: params.redirectUri,
    nonce,
    codeVerifier,
    returnTo: params.returnTo,
    createdAt: now,
  });
  const url = new URL(metadata.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.provider.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set(
    "code_challenge",
    createHash("sha256").update(codeVerifier).digest("base64url"),
  );
  url.searchParams.set("code_challenge_method", "S256");
  return { authorizationUrl: url.toString(), state };
}

/**
 * Finish a sign-in from the provider's redirect. The state is consumed whether
 * or not the rest succeeds, so a callback URL can never be replayed.
 * `browserState` is the copy the browser carried in its own cookie: a callback
 * the browser did not start is refused even when its state is known here.
 */
export async function completeControlUiOidcSignIn(params: {
  provider: ControlUiOidcProviderConfig;
  state: string | undefined;
  browserState: string | undefined;
  code: string | undefined;
}): Promise<VerifiedControlUiOidcIdentity & { returnTo: string }> {
  const { state, browserState, code } = params;
  const pending = state ? pendingSignIns.get(state) : undefined;
  if (state) {
    pendingSignIns.delete(state);
  }
  if (
    !state ||
    !pending ||
    !browserState ||
    !sameString(state, browserState) ||
    Date.now() - pending.createdAt >= CONTROL_UI_OIDC_PENDING_TTL_MS ||
    pending.issuer !== params.provider.issuer ||
    pending.clientId !== params.provider.clientId
  ) {
    throw new ControlUiOidcError("state_mismatch");
  }
  if (!code) {
    throw new ControlUiOidcError("code_exchange_failed");
  }
  const metadata = await resolveProviderMetadata(params.provider.issuer);
  let tokens: Record<string, unknown>;
  try {
    tokens = await fetchJson(metadata.tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: pending.redirectUri,
        client_id: params.provider.clientId,
        client_secret: params.provider.clientSecret,
        code_verifier: pending.codeVerifier,
      }).toString(),
    });
  } catch (error) {
    throw new ControlUiOidcError("code_exchange_failed", String(error));
  }
  if (typeof tokens.id_token !== "string") {
    throw new ControlUiOidcError("code_exchange_failed", "token response carried no id_token");
  }
  const identity = await verifyControlUiOidcIdToken({
    idToken: tokens.id_token,
    issuer: params.provider.issuer,
    clientId: params.provider.clientId,
    nonce: pending.nonce,
    ...(params.provider.rolesClaim === undefined ? {} : { rolesClaim: params.provider.rolesClaim }),
  });
  return { ...identity, returnTo: pending.returnTo };
}
