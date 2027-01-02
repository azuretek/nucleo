import { generateKeyPairSync, sign } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  checkControlUiOidcPerson,
  CONTROL_UI_OIDC_STATE_COOKIE,
  handleControlUiOidcHttpRequest,
  sanitizeControlUiOidcReturnTo,
  type ControlUiOidcPersonCheck,
} from "./control-ui-oidc-http.js";
import { isControlUiOidcRoutePath } from "./control-ui-oidc-routes.js";
import {
  CONTROL_UI_OIDC_SESSION_COOKIE,
  resetControlUiOidcSessionsForTest,
  resolveControlUiOidcSession,
} from "./control-ui-oidc-session.js";
import { resetControlUiOidcStateForTest } from "./control-ui-oidc.js";
import { resolveOperatorRoleSelection } from "./operator-role-policy.js";

const issuer = "https://accounts.example.test";
const clientId = "control-ui-client";
const origin = "https://gateway.example.test";
const kid = "provider-key";
const providerKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const roles = {
  default: "member",
  definitions: { member: { sessions: { others: "none" } } },
} as const;

function config(overrides: Record<string, unknown> = {}, oidc: Record<string, unknown> = {}) {
  return {
    gateway: {
      publicOrigin: origin,
      auth: { oidc: { issuer, clientId, clientSecret: "client-secret-value", ...oidc } },
      roles,
      ...overrides,
    },
  } as unknown as OpenClawConfig;
}

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
// Extra claims the fake provider puts in the next ID token, such as a groups claim.
let tokenClaims: Record<string, unknown> = {};
function idToken(nonce: string) {
  const now = Math.floor(Date.now() / 1000);
  const signed =
    encode({ alg: "RS256", kid }) +
    "." +
    encode({
      iss: issuer,
      aud: clientId,
      sub: "subject-123",
      email: "avery@example.test",
      email_verified: true,
      exp: now + 300,
      iat: now,
      nonce,
      ...tokenClaims,
    });
  return (
    signed +
    "." +
    sign("RSA-SHA256", Buffer.from(signed), providerKey.privateKey).toString("base64url")
  );
}

// The fake provider learns the nonce from the authorization URL and returns it for that code.
const nonceByCode = new Map<string, string>();

beforeEach(() => {
  resetControlUiOidcStateForTest();
  resetControlUiOidcSessionsForTest();
  nonceByCode.clear();
  tokenClaims = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === issuer + "/.well-known/openid-configuration") {
        return Response.json({
          issuer,
          authorization_endpoint: issuer + "/authorize",
          token_endpoint: issuer + "/token",
          jwks_uri: issuer + "/jwks",
        });
      }
      if (url === issuer + "/jwks") {
        return Response.json({
          keys: [{ ...providerKey.publicKey.export({ format: "jwk" }), kid, use: "sig" }],
        });
      }
      if (url === issuer + "/token" && init?.method === "POST") {
        const form = new URLSearchParams(await new Response(init.body).text());
        const code = form.get("code") ?? "";
        return Response.json({ id_token: idToken(nonceByCode.get(code) ?? "") });
      }
      return new Response(null, { status: 404 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Captured = { status?: number; headers: Record<string, unknown>; body: string };

async function request(
  cfg: OpenClawConfig,
  method: string,
  url: string,
  headers: Record<string, string> = {},
  checkPerson: typeof checkControlUiOidcPerson = async () => ({
    ok: true,
    profileId: "profile-avery",
    role: "member",
  }),
) {
  const captured: Captured = { headers: {}, body: "" };
  const res = {
    writeHead(status: number, head: Record<string, unknown>) {
      captured.status = status;
      captured.headers = head;
      return res;
    },
    end(chunk?: string) {
      captured.body = chunk ?? "";
    },
  };
  const handled = await handleControlUiOidcHttpRequest(
    { method, url, headers } as unknown as IncomingMessage,
    res as unknown as ServerResponse,
    { basePath: "", config: cfg, checkPerson },
  );
  return { handled, ...captured };
}

function setCookies(response: Captured): string[] {
  const value = response.headers["set-cookie"];
  if (Array.isArray(value)) {
    return value.filter((line): line is string => typeof line === "string");
  }
  return typeof value === "string" ? [value] : [];
}

function cookieValue(response: Captured, name: string) {
  const line = setCookies(response).find((cookie) => cookie.startsWith(name + "="));
  return line?.slice(name.length + 1).split(";")[0];
}

async function start(cfg = config(), returnTo?: string) {
  const query = returnTo === undefined ? "" : "?returnTo=" + encodeURIComponent(returnTo);
  const response = await request(cfg, "GET", "/auth/oidc/start" + query);
  const location = new URL(String(response.headers.location));
  const state = location.searchParams.get("state") ?? "";
  nonceByCode.set("code-" + state, location.searchParams.get("nonce") ?? "");
  return { response, location, state, code: "code-" + state };
}

function callback(
  cfg: OpenClawConfig,
  params: { state: string; code: string; cookie?: string },
  checkPerson?: typeof checkControlUiOidcPerson,
) {
  return request(
    cfg,
    "GET",
    "/auth/oidc/callback?state=" + params.state + "&code=" + params.code,
    params.cookie === undefined ? {} : { cookie: params.cookie },
    checkPerson,
  );
}

describe("Control UI OIDC routes", () => {
  it("claims no path without gateway.auth.oidc, and only its own paths with it", async () => {
    const none = { gateway: { publicOrigin: origin } } as unknown as OpenClawConfig;
    expect(isControlUiOidcRoutePath("/auth/oidc/start", none, "")).toBe(false);
    expect((await request(none, "GET", "/auth/oidc/start")).handled).toBe(false);
    expect(isControlUiOidcRoutePath("/auth/oidc/start", config(), "")).toBe(true);
    expect(isControlUiOidcRoutePath("/ui/auth/oidc/callback", config(), "/ui")).toBe(true);
    expect(isControlUiOidcRoutePath("/auth/oidc/other", config(), "")).toBe(false);
    expect((await request(config(), "GET", "/chat")).handled).toBe(false);
  });

  it("starts at the provider with PKCE and binds the state to this browser", async () => {
    const { response, location, state } = await start();
    expect(response.status).toBe(302);
    expect(location.origin + location.pathname).toBe(issuer + "/authorize");
    expect(location.searchParams.get("redirect_uri")).toBe(origin + "/auth/oidc/callback");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    const cookie = setCookies(response).find((line) =>
      line.startsWith(CONTROL_UI_OIDC_STATE_COOKIE + "="),
    );
    expect(cookie).toContain(state);
    expect(cookie).toContain("Path=/auth/oidc/callback");
    expect(cookie).toMatch(/HttpOnly; Secure; SameSite=Lax/u);
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("builds the callback from the configured origin, never the Host header", async () => {
    const response = await request(config(), "GET", "/auth/oidc/start", {
      host: "attacker.example.test",
    });
    const location = new URL(String(response.headers.location));
    expect(location.searchParams.get("redirect_uri")).toBe(origin + "/auth/oidc/callback");
    const unpublished = config({ publicOrigin: undefined });
    expect((await request(unpublished, "GET", "/auth/oidc/start")).status).toBe(503);
    const plainHttp = config({ publicOrigin: "http://gateway.example.test" });
    expect((await request(plainHttp, "GET", "/auth/oidc/start")).status).toBe(503);
  });

  it("refuses to start while the client secret is unresolved", async () => {
    const cfg = config({}, { clientSecret: { source: "env", provider: "default", id: "X" } });
    const response = await request(cfg, "GET", "/auth/oidc/start");
    expect(response.status).toBe(503);
    expect(response.headers.location).toBeUndefined();
  });

  it("signs the person in, sets the session cookie and returns to the page they started on", async () => {
    const cfg = config();
    const started = await start(cfg, "/chat?session=main");
    const response = await callback(cfg, {
      ...started,
      cookie: CONTROL_UI_OIDC_STATE_COOKIE + "=" + started.state,
    });
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe("/chat?session=main");
    const token = cookieValue(response, CONTROL_UI_OIDC_SESSION_COOKIE);
    expect(token).toBeTruthy();
    expect(resolveControlUiOidcSession(token, { issuer, clientId })?.email).toBe(
      "avery@example.test",
    );
    const sessionCookie = setCookies(response).find((line) =>
      line.startsWith(CONTROL_UI_OIDC_SESSION_COOKIE + "="),
    );
    expect(sessionCookie).toMatch(/Path=\/; HttpOnly; Secure; SameSite=Lax/u);
    // The state cookie is cleared in the same response.
    expect(cookieValue(response, CONTROL_UI_OIDC_STATE_COOKIE)).toBe("");
  });

  it("returns to this Control UI when the start link hides another host behind dot segments", async () => {
    const cfg = config();
    const started = await start(cfg, "/.//attacker.example.test/");
    const response = await callback(cfg, {
      ...started,
      cookie: CONTROL_UI_OIDC_STATE_COOKIE + "=" + started.state,
    });
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe("/");
  });

  it("refuses a callback this browser did not start, and never replays one", async () => {
    const cfg = config();
    const noCookie = await start(cfg);
    const refused = await callback(cfg, noCookie);
    expect(refused.status).toBe(403);
    expect(refused.body).toContain("state_mismatch");
    expect(cookieValue(refused, CONTROL_UI_OIDC_SESSION_COOKIE)).toBeUndefined();

    const other = await start(cfg);
    const mismatched = await callback(cfg, {
      ...other,
      cookie: CONTROL_UI_OIDC_STATE_COOKIE + "=someone-elses-state",
    });
    expect(mismatched.status).toBe(403);
    expect(mismatched.body).toContain("state_mismatch");

    const good = await start(cfg);
    const cookie = CONTROL_UI_OIDC_STATE_COOKIE + "=" + good.state;
    expect((await callback(cfg, { ...good, cookie })).status).toBe(302);
    const replay = await callback(cfg, { ...good, cookie });
    expect(replay.status).toBe(403);
    expect(replay.body).toContain("state_mismatch");
  });

  it("refuses a provider error without exchanging a code", async () => {
    const cfg = config();
    const started = await start(cfg);
    const response = await request(
      cfg,
      "GET",
      "/auth/oidc/callback?state=" + started.state + "&error=access_denied&code=" + started.code,
      { cookie: CONTROL_UI_OIDC_STATE_COOKIE + "=" + started.state },
    );
    expect(response.status).toBe(403);
    expect(response.body).toContain("code_exchange_failed");
  });

  it.each<ControlUiOidcPersonCheck & { ok: false }>([
    { ok: false, reason: "no_profile" },
    { ok: false, reason: "no_role" },
    { ok: false, reason: "subject_mismatch" },
    { ok: false, reason: "email_mismatch" },
  ])("refuses a verified person with $reason and issues no session", async (refusal) => {
    const cfg = config();
    const started = await start(cfg);
    const response = await callback(
      cfg,
      { ...started, cookie: CONTROL_UI_OIDC_STATE_COOKIE + "=" + started.state },
      async () => refusal,
    );
    expect(response.status).toBe(403);
    expect(response.body).toContain(refusal.reason);
    expect(cookieValue(response, CONTROL_UI_OIDC_SESSION_COOKIE)).toBeUndefined();
  });

  it("resolves the person by the verified token's issuer and subject", async () => {
    const cfg = config();
    const started = await start(cfg);
    const seen: unknown[] = [];
    const response = await callback(
      cfg,
      { ...started, cookie: CONTROL_UI_OIDC_STATE_COOKIE + "=" + started.state },
      async ({ issuer: checkedIssuer, subject, email }) => {
        seen.push({ issuer: checkedIssuer, subject, email });
        return { ok: true, profileId: "profile-avery", role: "member" };
      },
    );
    expect(response.status).toBe(302);
    expect(seen).toEqual([{ issuer, subject: "subject-123", email: "avery@example.test" }]);
  });

  it("signs out a same-origin POST, revoking the session", async () => {
    const cfg = config();
    const started = await start(cfg);
    const signedIn = await callback(cfg, {
      ...started,
      cookie: CONTROL_UI_OIDC_STATE_COOKIE + "=" + started.state,
    });
    const token = cookieValue(signedIn, CONTROL_UI_OIDC_SESSION_COOKIE);
    const cookie = CONTROL_UI_OIDC_SESSION_COOKIE + "=" + token;

    expect((await request(cfg, "GET", "/auth/oidc/signout", { cookie })).status).toBe(405);
    const crossSite = await request(cfg, "POST", "/auth/oidc/signout", {
      cookie,
      origin: "https://attacker.example.test",
    });
    expect(crossSite.status).toBe(403);
    expect(resolveControlUiOidcSession(token, { issuer, clientId })).toBeDefined();

    const response = await request(cfg, "POST", "/auth/oidc/signout", { cookie, origin });
    expect(response.status).toBe(303);
    expect(response.headers.location).toBe("/");
    expect(setCookies(response).join("\n")).toContain(
      CONTROL_UI_OIDC_SESSION_COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
    );
    expect(resolveControlUiOidcSession(token, { issuer, clientId })).toBeUndefined();
  });
});

describe("sanitizeControlUiOidcReturnTo", () => {
  it.each([
    [null, "", "/"],
    ["/chat?x=1#top", "", "/chat?x=1#top"],
    ["//attacker.example.test/", "", "/"],
    ["/\\attacker.example.test", "", "/"],
    ["/.//attacker.example.test/", "", "/"],
    ["/%2e//attacker.example.test/", "", "/"],
    ["/a/..//attacker.example.test/", "", "/"],
    ["/./chat", "", "/chat"],
    ["https://attacker.example.test/", "", "/"],
    ["/ui/chat", "/ui", "/ui/chat"],
    ["/elsewhere", "/ui", "/ui/"],
    ["/ui-other", "/ui", "/ui/"],
  ])("%s under %j returns %s", (raw, base, expected) => {
    expect(sanitizeControlUiOidcReturnTo(raw, base)).toBe(expected);
  });
});

describe("Control UI OIDC roles claim", () => {
  const groupRoles = {
    default: "member",
    definitions: {
      member: { sessions: { others: "none" } },
      admin: { sessions: { others: "write" } },
    },
    assignments: { byOidcGroup: { ops: "admin" } },
  };

  async function signIn(cfg: OpenClawConfig, seen: unknown[]) {
    const started = await start(cfg);
    return callback(
      cfg,
      { ...started, cookie: CONTROL_UI_OIDC_STATE_COOKIE + "=" + started.state },
      async (params) => {
        seen.push(params.groups);
        return { ok: true, profileId: "profile-avery", role: "member" };
      },
    );
  }

  it("signs in with the mapped group's role and drops it at a later sign-in without the group", async () => {
    const cfg = config({ roles: groupRoles }, { rolesClaim: "groups" });
    const seen: unknown[] = [];
    const role = () => resolveOperatorRoleSelection("profile-avery", null, cfg, null);

    tokenClaims = { groups: ["staff", "ops"] };
    const first = await signIn(cfg, seen);
    expect(first.status).toBe(302);
    const token = cookieValue(first, CONTROL_UI_OIDC_SESSION_COOKIE);
    expect(resolveControlUiOidcSession(token, { issuer, clientId })).toMatchObject({
      profileId: "profile-avery",
      groups: ["staff", "ops"],
    });
    expect(role()).toEqual({ effectiveRole: "admin", roleSource: "oidcGroup" });

    tokenClaims = { groups: ["staff"] };
    expect((await signIn(cfg, seen)).status).toBe(302);
    expect(role()).toEqual({ effectiveRole: "member", roleSource: "default" });
    expect(seen).toEqual([["staff", "ops"], ["staff"]]);
  });

  it("treats a missing or malformed claim as no groups and still signs the person in", async () => {
    const cfg = config({ roles: groupRoles }, { rolesClaim: ["realm_access", "roles"] });
    const seen: unknown[] = [];
    tokenClaims = { realm_access: { roles: ["ops"] } };
    await signIn(cfg, seen);
    tokenClaims = { realm_access: { roles: ["ops", 1] } };
    const malformed = await signIn(cfg, seen);
    expect(malformed.status).toBe(302);
    expect(malformed.body).not.toContain("ops");
    tokenClaims = {};
    expect((await signIn(cfg, seen)).status).toBe(302);
    expect(seen).toEqual([["ops"], [], []]);
    expect(resolveOperatorRoleSelection("profile-avery", null, cfg, null).roleSource).toBe(
      "default",
    );
  });

  it("passes no groups and stores none without rolesClaim", async () => {
    const cfg = config();
    const seen: unknown[] = [];
    tokenClaims = { groups: ["ops"] };
    const response = await signIn(cfg, seen);
    const token = cookieValue(response, CONTROL_UI_OIDC_SESSION_COOKIE);
    expect(seen).toEqual([undefined]);
    expect(resolveControlUiOidcSession(token, { issuer, clientId })?.groups).toBeUndefined();
  });
});
