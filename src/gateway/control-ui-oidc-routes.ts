import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeControlUiBasePath } from "./control-ui-shared.js";

/**
 * Paths of the Control UI OpenID Connect routes. Kept apart from their handler
 * so the request router can match them without loading the sign-in code.
 */

export const CONTROL_UI_OIDC_DEFAULT_REDIRECT_PATH = "/auth/oidc/callback";
const START_PATH = "/auth/oidc/start";
const SIGN_OUT_PATH = "/auth/oidc/signout";

export type ControlUiOidcRoutePaths = {
  start: string;
  callback: string;
  signOut: string;
  /** Cookie path for the session: the Control UI base path, or / at the root. */
  sessionCookiePath: string;
  basePath: string;
};

export function resolveControlUiOidcRoutePaths(
  basePath: string | undefined,
  redirectPath: string | undefined,
): ControlUiOidcRoutePaths {
  const base = normalizeControlUiBasePath(basePath);
  return {
    start: base + START_PATH,
    callback: base + (redirectPath ?? CONTROL_UI_OIDC_DEFAULT_REDIRECT_PATH),
    signOut: base + SIGN_OUT_PATH,
    sessionCookiePath: base || "/",
    basePath: base,
  };
}

/** The provider's brand for the sign-in button; any other issuer is a generic provider. */
export function resolveControlUiOidcProvider(issuer: string): "google" | "oidc" {
  return issuer === "https://accounts.google.com" ? "google" : "oidc";
}

/** Whether a request path belongs to these routes, so the caller loads the handler only for them. */
export function isControlUiOidcRoutePath(
  pathname: string,
  config: Pick<OpenClawConfig, "gateway"> | undefined,
  basePath: string | undefined,
): boolean {
  const oidc = config?.gateway?.auth?.oidc;
  if (!oidc) {
    return false;
  }
  const paths = resolveControlUiOidcRoutePaths(basePath, oidc.redirectPath);
  return pathname === paths.start || pathname === paths.callback || pathname === paths.signOut;
}
