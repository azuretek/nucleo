import {
  CONTROL_UI_OIDC_SIGN_IN_ATTRIBUTE,
  type ControlUiOidcSignIn,
} from "../../../src/gateway/control-ui-bootstrap-contract.js";

/** Reads the public sign-in entry the Gateway serves when OpenID Connect is configured. */
export function readOidcSignInDocumentEntry(
  root = document.documentElement,
): ControlUiOidcSignIn | null {
  const raw = root.getAttribute(CONTROL_UI_OIDC_SIGN_IN_ATTRIBUTE);
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      "startPath" in parsed &&
      typeof parsed.startPath === "string" &&
      parsed.startPath.startsWith("/") &&
      !parsed.startPath.startsWith("//") &&
      "provider" in parsed &&
      (parsed.provider === "google" || parsed.provider === "oidc")
    ) {
      return { startPath: parsed.startPath, provider: parsed.provider };
    }
  } catch {
    // A malformed entry offers no sign-in rather than a broken link.
  }
  return null;
}

/** The start route, asking the Gateway to return to this page once the person is signed in. */
export function oidcSignInHref(
  startPath: string,
  location: Pick<Location, "pathname" | "search">,
): string {
  return startPath + "?returnTo=" + encodeURIComponent(location.pathname + location.search);
}
