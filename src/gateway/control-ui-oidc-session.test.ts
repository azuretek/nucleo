import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTROL_UI_OIDC_SESSION_COOKIE,
  CONTROL_UI_OIDC_SESSION_IDLE_MS,
  CONTROL_UI_OIDC_SESSION_MAX_MS,
  issueControlUiOidcSession,
  readControlUiOidcSessionCookie,
  resetControlUiOidcSessionsForTest,
  resolveControlUiOidcSession,
  revokeControlUiOidcSession,
  revokeControlUiOidcSessionsForSubject,
  serializeClearedControlUiOidcSessionCookie,
  serializeControlUiOidcSessionCookie,
} from "./control-ui-oidc-session.js";

const provider = { issuer: "https://accounts.example.test", clientId: "client-a" };
const identity = { ...provider, subject: "sub-1", email: "riley@example.test" };

afterEach(() => {
  resetControlUiOidcSessionsForTest();
});

// Change the last character to a different one; a fixed replacement letter
// would equal the original whenever the random token already ends with it.
const tamper = (token: string) => token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");

describe("control UI OIDC sessions", () => {
  it("resolves an issued session and stores only a digest of its token", () => {
    const { token } = issueControlUiOidcSession(identity, 1_000);
    expect(token).toMatch(/^[\w-]{43}$/u);
    expect(resolveControlUiOidcSession(token, provider, 2_000)?.email).toBe("riley@example.test");
    expect(resolveControlUiOidcSession(tamper(token), provider, 2_000)).toBeUndefined();
  });

  it("refuses an unknown or missing token", () => {
    expect(resolveControlUiOidcSession(undefined, provider)).toBeUndefined();
    expect(resolveControlUiOidcSession("not-issued", provider)).toBeUndefined();
  });

  it("expires an idle session and slides the expiry while it is used", () => {
    const { token } = issueControlUiOidcSession(identity, 0);
    const half = CONTROL_UI_OIDC_SESSION_IDLE_MS / 2;
    expect(resolveControlUiOidcSession(token, provider, half)).toBeDefined();
    // Still valid past the original idle expiry because it was used at half.
    expect(
      resolveControlUiOidcSession(token, provider, CONTROL_UI_OIDC_SESSION_IDLE_MS + 1),
    ).toBeDefined();
    const idle = issueControlUiOidcSession(identity, 0).token;
    expect(
      resolveControlUiOidcSession(idle, provider, CONTROL_UI_OIDC_SESSION_IDLE_MS),
    ).toBeUndefined();
    // An expired session is forgotten, not revived by a later clock.
    expect(resolveControlUiOidcSession(idle, provider, 1)).toBeUndefined();
  });

  it("never slides a session past its absolute lifetime", () => {
    const { token } = issueControlUiOidcSession(identity, 0);
    const step = CONTROL_UI_OIDC_SESSION_IDLE_MS - 1;
    let now = 0;
    while (now + step < CONTROL_UI_OIDC_SESSION_MAX_MS) {
      now += step;
      expect(resolveControlUiOidcSession(token, provider, now)).toBeDefined();
    }
    expect(
      resolveControlUiOidcSession(token, provider, CONTROL_UI_OIDC_SESSION_MAX_MS),
    ).toBeUndefined();
  });

  it("revokes one session, and every session of a subject", () => {
    const first = issueControlUiOidcSession(identity).token;
    const second = issueControlUiOidcSession(identity).token;
    const other = issueControlUiOidcSession({ ...identity, subject: "sub-2" }).token;
    expect(revokeControlUiOidcSession(first)).toBe(true);
    expect(revokeControlUiOidcSession(first)).toBe(false);
    expect(resolveControlUiOidcSession(first, provider)).toBeUndefined();
    expect(revokeControlUiOidcSessionsForSubject(provider.issuer, "sub-1")).toBe(1);
    expect(resolveControlUiOidcSession(second, provider)).toBeUndefined();
    expect(resolveControlUiOidcSession(other, provider)).toBeDefined();
  });

  it("refuses a session issued for a different provider than the one configured", () => {
    const { token } = issueControlUiOidcSession(identity);
    expect(
      resolveControlUiOidcSession(token, { ...provider, clientId: "client-b" }),
    ).toBeUndefined();
    // Dropped, so restoring the old provider does not revive it.
    expect(resolveControlUiOidcSession(token, provider)).toBeUndefined();
  });

  it("reads the cookie by exact name and refuses a repeated one", () => {
    const name = CONTROL_UI_OIDC_SESSION_COOKIE;
    expect(readControlUiOidcSessionCookie({ headers: {} })).toEqual({ present: false });
    expect(
      readControlUiOidcSessionCookie({ headers: { cookie: "x" + name + "=a; theme=dark" } }),
    ).toEqual({ present: false });
    expect(
      readControlUiOidcSessionCookie({ headers: { cookie: "a=1; " + name + "=tok" } }),
    ).toEqual({ present: true, token: "tok" });
    expect(
      readControlUiOidcSessionCookie({ headers: { cookie: name + "=one; " + name + "=two" } }),
    ).toEqual({ present: true, token: undefined });
  });

  it("serializes HttpOnly, Secure, SameSite cookies and a clearing cookie", () => {
    const set = serializeControlUiOidcSessionCookie({ token: "tok", path: "/" });
    expect(set).toContain(CONTROL_UI_OIDC_SESSION_COOKIE + "=tok");
    for (const part of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) {
      expect(set).toContain(part);
    }
    expect(set).toContain("Max-Age=" + CONTROL_UI_OIDC_SESSION_MAX_MS / 1000);
    expect(serializeClearedControlUiOidcSessionCookie("/")).toContain("Max-Age=0");
  });

  it("uses the wall clock by default", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      const { token } = issueControlUiOidcSession(identity);
      vi.setSystemTime(CONTROL_UI_OIDC_SESSION_IDLE_MS);
      expect(resolveControlUiOidcSession(token, provider)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
