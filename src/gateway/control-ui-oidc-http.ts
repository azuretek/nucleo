import type { IncomingMessage, ServerResponse } from "node:http";
import { resolveGatewayPublicOrigin } from "../config/gateway-public-origin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveCanonicalUserProfileForOidcSubject } from "../state/user-profile-writes.js";
import { describeControlUiOidcRolesClaim } from "./control-ui-oidc-groups.js";
import { resolveControlUiOidcRoutePaths } from "./control-ui-oidc-routes.js";
import {
  CONTROL_UI_OIDC_SESSION_MAX_MS,
  issueControlUiOidcSession,
  readControlUiOidcSessionCookie,
  revokeControlUiOidcSession,
  serializeClearedControlUiOidcSessionCookie,
  serializeControlUiOidcSessionCookie,
} from "./control-ui-oidc-session.js";
import {
  beginControlUiOidcSignIn,
  completeControlUiOidcSignIn,
  CONTROL_UI_OIDC_PENDING_TTL_MS,
  ControlUiOidcError,
  type ControlUiOidcProviderConfig,
} from "./control-ui-oidc.js";
import { isLoopbackHost } from "./net.js";
import { isNamedOperatorRoleEnforcementEnabled } from "./operator-role-enforcement.js";
import { resolveOperatorRoleSelection } from "./operator-role-policy.js";
import { getTailscalePublishedOrigin } from "./tailscale-published-origin.js";

/**
 * The browser half of Control UI sign-in through OpenID Connect: a start route
 * that sends the browser to the provider, the callback that verifies the result
 * and issues a Gateway session cookie, and a sign-out that revokes it. The
 * routes exist only while gateway.auth.oidc is configured.
 */

const log = createSubsystemLogger("gateway/control-ui-oidc");

export const CONTROL_UI_OIDC_STATE_COOKIE = "openclaw_oidc_state";
export type ControlUiOidcPersonCheck =
  | { ok: true; profileId: string; role: string }
  | { ok: false; reason: "no_profile" | "no_role" | "subject_mismatch" | "email_mismatch" };

/**
 * Map a verified identity to its profile and gateway.roles role. The profile is
 * found by the issuer and subject; the email is used only to find the profile a
 * first sign-in binds the subject to, so a reassigned address never reaches the
 * previous owner's profile and a changed address keeps its own. An unbound
 * subject whose email names no profile is refused unless
 * gateway.auth.oidc.createProfiles allows creating one, and the two conflicts
 * (`subject_mismatch`, `email_mismatch`) are refused without re-binding.
 * Without gateway.roles.default there is no role to grant, so everyone is refused.
 * `groups` are this sign-in's roles-claim values; they decide the role in place
 * of any earlier sign-in's, so the role checked here is the one the session gets.
 */
export async function checkControlUiOidcPerson(params: {
  issuer: string;
  subject: string;
  email: string;
  config: OpenClawConfig;
  groups?: readonly string[];
}): Promise<ControlUiOidcPersonCheck> {
  const { config } = params;
  if (!isNamedOperatorRoleEnforcementEnabled(config)) {
    return { ok: false, reason: "no_role" };
  }
  const resolved = await resolveCanonicalUserProfileForOidcSubject({
    issuer: params.issuer,
    subject: params.subject,
    email: params.email,
    createProfile: config.gateway?.auth?.oidc?.createProfiles === true,
  });
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason };
  }
  const { profile } = resolved;
  const { effectiveRole } = resolveOperatorRoleSelection(
    profile.id,
    profile.role ?? null,
    config,
    null,
    undefined,
    params.groups === undefined ? undefined : { oidcGroups: params.groups },
  );
  if (!effectiveRole) {
    return { ok: false, reason: "no_role" };
  }
  return { ok: true, profileId: profile.id, role: effectiveRole };
}

export type ControlUiOidcHttpOptions = {
  basePath?: string;
  config: OpenClawConfig;
  /** Test seam; defaults to the profile catalog and gateway.roles. */
  checkPerson?: typeof checkControlUiOidcPerson;
};

function respondText(res: ServerResponse, status: number, body: string, headers = {}): true {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(body);
  return true;
}

function respondRedirect(
  res: ServerResponse,
  status: 302 | 303,
  location: string,
  cookies: string[],
) {
  res.writeHead(status, {
    location,
    "cache-control": "no-store",
    ...(cookies.length > 0 ? { "set-cookie": cookies } : {}),
  });
  res.end();
  return true;
}

/**
 * The origin the provider redirects back to. It comes from configuration or
 * the published Tailscale origin, never from the request's Host header, so a
 * forged Host cannot steer the callback anywhere else.
 */
export function resolveControlUiOidcRedirectOrigin(
  config: Pick<OpenClawConfig, "gateway">,
): string | undefined {
  const origin = resolveGatewayPublicOrigin(config) ?? getTailscalePublishedOrigin()?.origin;
  if (!origin) {
    return undefined;
  }
  const url = new URL(origin);
  return url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname))
    ? url.origin
    : undefined;
}

function resolveProvider(config: OpenClawConfig): ControlUiOidcProviderConfig | undefined {
  const oidc = config.gateway?.auth?.oidc;
  // The runtime snapshot carries the resolved secret; an unresolved SecretRef is not a string.
  const clientSecret = typeof oidc?.clientSecret === "string" ? oidc.clientSecret.trim() : "";
  if (!oidc || !clientSecret) {
    return undefined;
  }
  return {
    issuer: oidc.issuer,
    clientId: oidc.clientId,
    clientSecret,
    ...(oidc.rolesClaim === undefined ? {} : { rolesClaim: oidc.rolesClaim }),
  };
}

/**
 * A return target is a path on this Control UI only: absolute paths under the
 * base path, never a scheme-relative or backslash form a browser would treat
 * as another host. The check runs again on the parsed path, because parsing
 * removes dot segments and can turn "/./" followed by "/host" into "//host".
 */
export function sanitizeControlUiOidcReturnTo(raw: string | null, basePath: string): string {
  const fallback = basePath + "/";
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) {
    return fallback;
  }
  let url: URL;
  try {
    url = new URL(raw, "https://control-ui.invalid");
  } catch {
    return fallback;
  }
  if (url.origin !== "https://control-ui.invalid" || url.pathname.startsWith("//")) {
    return fallback;
  }
  if (basePath && url.pathname !== basePath && !url.pathname.startsWith(basePath + "/")) {
    return fallback;
  }
  return url.pathname + url.search + url.hash;
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers.cookie;
  const raw = Array.isArray(header) ? header.join(";") : header;
  const values: string[] = [];
  for (const part of raw?.split(";") ?? []) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) {
      values.push(part.slice(index + 1).trim());
    }
  }
  // A repeated cookie is ambiguous, so it counts as absent.
  return values.length === 1 && values[0] ? values[0] : undefined;
}

function stateCookie(value: string, path: string, maxAgeSeconds: number): string {
  return (
    CONTROL_UI_OIDC_STATE_COOKIE +
    "=" +
    value +
    "; Path=" +
    path +
    "; HttpOnly; Secure; SameSite=Lax; Max-Age=" +
    String(maxAgeSeconds)
  );
}

/** Sign-out changes state, so it must come from this Control UI's own pages. */
function isSameOriginPost(req: IncomingMessage, redirectOrigin: string | undefined): boolean {
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin) {
    return origin !== "null" && origin === redirectOrigin;
  }
  return req.headers["sec-fetch-site"] === "same-origin";
}

/** Handle the three routes; false when the path is not one of them. */
export async function handleControlUiOidcHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: ControlUiOidcHttpOptions,
): Promise<boolean> {
  const oidc = options.config.gateway?.auth?.oidc;
  if (!oidc) {
    return false;
  }
  const paths = resolveControlUiOidcRoutePaths(options.basePath, oidc.redirectPath);
  const url = new URL(req.url ?? "/", "http://gateway.invalid");
  const pathname = url.pathname;
  if (pathname !== paths.start && pathname !== paths.callback && pathname !== paths.signOut) {
    return false;
  }
  const redirectOrigin = resolveControlUiOidcRedirectOrigin(options.config);

  if (pathname === paths.signOut) {
    if (req.method !== "POST") {
      return respondText(res, 405, "Method Not Allowed", { allow: "POST" });
    }
    if (!isSameOriginPost(req, redirectOrigin)) {
      return respondText(res, 403, "Sign-out refused: cross-origin request");
    }
    const cookie = readControlUiOidcSessionCookie(req);
    if (cookie.present && cookie.token) {
      revokeControlUiOidcSession(cookie.token);
    }
    return respondRedirect(res, 303, paths.basePath + "/", [
      serializeClearedControlUiOidcSessionCookie(paths.sessionCookiePath),
    ]);
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    return respondText(res, 405, "Method Not Allowed", { allow: "GET" });
  }
  const provider = resolveProvider(options.config);
  if (!provider) {
    return respondText(
      res,
      503,
      "Sign-in unavailable: the OpenID Connect client secret is not resolved",
    );
  }
  if (!redirectOrigin) {
    return respondText(
      res,
      503,
      "Sign-in unavailable: set gateway.publicOrigin to this Gateway's HTTPS origin",
    );
  }

  if (pathname === paths.start) {
    let started: { authorizationUrl: string; state: string };
    try {
      started = await beginControlUiOidcSignIn({
        provider,
        redirectUri: redirectOrigin + paths.callback,
        returnTo: sanitizeControlUiOidcReturnTo(url.searchParams.get("returnTo"), paths.basePath),
      });
    } catch (error) {
      log.warn("sign-in start failed: " + String(error));
      return respondText(res, 502, "Sign-in unavailable: provider_unavailable");
    }
    return respondRedirect(res, 302, started.authorizationUrl, [
      stateCookie(started.state, paths.callback, Math.ceil(CONTROL_UI_OIDC_PENDING_TTL_MS / 1000)),
    ]);
  }

  // Callback: the state cookie is spent whatever happens next.
  const clearState = stateCookie("", paths.callback, 0);
  let identity: Awaited<ReturnType<typeof completeControlUiOidcSignIn>>;
  try {
    identity = await completeControlUiOidcSignIn({
      provider,
      state: url.searchParams.get("state") ?? undefined,
      browserState: readCookie(req, CONTROL_UI_OIDC_STATE_COOKIE),
      // A provider-side error carries no code, which the exchange refuses after consuming state.
      code: url.searchParams.get("error") ? undefined : (url.searchParams.get("code") ?? undefined),
    });
  } catch (error) {
    const reason = error instanceof ControlUiOidcError ? error.reason : "sign_in_failed";
    log.info("sign-in refused: " + reason);
    return respondText(res, 403, "Sign-in refused: " + reason, { "set-cookie": [clearState] });
  }
  // A configured claim that is missing or malformed counts as no groups, so the
  // next rule decides. The log names the claim and the reason, never its values.
  let groups: readonly string[] | undefined;
  if (identity.rolesClaim) {
    if (identity.rolesClaim.ok) {
      groups = identity.rolesClaim.values;
    } else {
      groups = [];
      log.info(
        "roles claim " +
          JSON.stringify(describeControlUiOidcRolesClaim(provider.rolesClaim ?? "")) +
          " " +
          identity.rolesClaim.reason +
          " in ID token; resolving the role without groups",
      );
    }
  }
  let person: ControlUiOidcPersonCheck;
  try {
    person = await (options.checkPerson ?? checkControlUiOidcPerson)({
      issuer: identity.issuer,
      subject: identity.subject,
      email: identity.email,
      config: options.config,
      ...(groups === undefined ? {} : { groups }),
    });
  } catch (error) {
    log.warn("profile resolution failed: " + String(error));
    return respondText(res, 503, "Sign-in unavailable: user_profile_unavailable", {
      "set-cookie": [clearState],
    });
  }
  if (!person.ok) {
    log.info("sign-in refused: " + person.reason);
    return respondText(res, 403, "Sign-in refused: " + person.reason, {
      "set-cookie": [clearState],
    });
  }
  const { token } = issueControlUiOidcSession({
    issuer: identity.issuer,
    clientId: provider.clientId,
    subject: identity.subject,
    email: identity.email,
    profileId: person.profileId,
    ...(groups === undefined ? {} : { groups }),
  });
  return respondRedirect(res, 302, identity.returnTo, [
    clearState,
    serializeControlUiOidcSessionCookie({
      token,
      path: paths.sessionCookiePath,
      maxAgeMs: CONTROL_UI_OIDC_SESSION_MAX_MS,
    }),
  ]);
}
