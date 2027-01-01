import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  authorizeControlUiReadHttpGatewayConnect,
  authorizeHttpGatewayConnect,
  authorizeWsControlUiGatewayConnect,
  resolveGatewayAuth,
} from "./auth.js";
import {
  CONTROL_UI_OIDC_SESSION_COOKIE,
  CONTROL_UI_OIDC_SESSION_IDLE_MS,
  issueControlUiOidcSession,
  resetControlUiOidcSessionsForTest,
  revokeControlUiOidcSession,
} from "./control-ui-oidc-session.js";

const provider = { issuer: "https://accounts.example.test", clientId: "client-a" };
const oidc = { ...provider, clientSecret: "client-secret-value" };
const token = "gateway-token-for-oidc-tests";

function request(cookie?: string): IncomingMessage {
  return {
    socket: { remoteAddress: "203.0.113.7", localPort: 18_789 },
    headers: { host: "gateway.example.test", ...(cookie ? { cookie } : {}) },
  } as unknown as IncomingMessage;
}

function sessionCookie(): { cookie: string; session: string } {
  const { token: session } = issueControlUiOidcSession({
    ...provider,
    subject: "sub-1",
    email: "riley@example.test",
  });
  return { cookie: CONTROL_UI_OIDC_SESSION_COOKIE + "=" + session, session };
}

const withOidc = () => resolveGatewayAuth({ authConfig: { mode: "token", token, oidc } });
const sameOrigin = { fetchSite: "same-origin", requestHost: "gateway.example.test" };

const surfaces = {
  ws: (auth: ReturnType<typeof withOidc>, req: IncomingMessage, connectToken?: string) =>
    authorizeWsControlUiGatewayConnect({
      auth,
      req,
      connectAuth: connectToken ? { token: connectToken } : null,
    }),
  http: (auth: ReturnType<typeof withOidc>, req: IncomingMessage, connectToken?: string) =>
    authorizeControlUiReadHttpGatewayConnect({
      auth,
      req,
      connectAuth: connectToken ? { token: connectToken } : null,
      browserOriginPolicy: sameOrigin,
    }),
};

afterEach(() => {
  resetControlUiOidcSessionsForTest();
  vi.useRealTimers();
});

describe("gateway auth with an OIDC session cookie", () => {
  it("carries the provider from gateway.auth.oidc, without its secret", () => {
    expect(withOidc().oidcProvider).toEqual(provider);
    expect(
      resolveGatewayAuth({ authConfig: { mode: "token", token } }).oidcProvider,
    ).toBeUndefined();
  });

  for (const [name, authorize] of Object.entries(surfaces)) {
    describe(name, () => {
      it("admits a live session as its verified email", async () => {
        const { cookie } = sessionCookie();
        const result = await authorize(withOidc(), request(cookie));
        expect(result).toMatchObject({
          ok: true,
          method: "oidc-session",
          user: "riley@example.test",
          oidcIdentity: { issuer: provider.issuer, subject: "sub-1", email: "riley@example.test" },
        });
      });

      it("refuses a revoked session", async () => {
        const { cookie, session } = sessionCookie();
        expect(revokeControlUiOidcSession(session)).toBe(true);
        expect(await authorize(withOidc(), request(cookie))).toEqual({
          ok: false,
          reason: "oidc_session_invalid",
        });
      });

      it("refuses an expired session", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const { cookie } = sessionCookie();
        vi.setSystemTime(CONTROL_UI_OIDC_SESSION_IDLE_MS);
        expect(await authorize(withOidc(), request(cookie))).toEqual({
          ok: false,
          reason: "oidc_session_invalid",
        });
      });

      it("refuses a forged session token", async () => {
        const cookie = CONTROL_UI_OIDC_SESSION_COOKIE + "=" + "A".repeat(43);
        expect((await authorize(withOidc(), request(cookie))).ok).toBe(false);
      });

      it("lets an explicit token keep its own authority beside a stale cookie", async () => {
        const cookie = CONTROL_UI_OIDC_SESSION_COOKIE + "=revoked";
        expect(await authorize(withOidc(), request(cookie), token)).toMatchObject({
          ok: true,
          method: "token",
        });
      });

      it("ignores the cookie when gateway.auth.oidc is absent", async () => {
        const { cookie } = sessionCookie();
        const auth = resolveGatewayAuth({ authConfig: { mode: "token", token } });
        const result = await authorize(auth, request(cookie));
        expect(result.ok).toBe(false);
        expect(result.method).not.toBe("oidc-session");
        expect(await authorize(auth, request(cookie), token)).toMatchObject({
          ok: true,
          method: "token",
        });
      });
    });
  }

  it("refuses a cookie-borne Control UI read from another origin", async () => {
    const { cookie } = sessionCookie();
    const result = await authorizeControlUiReadHttpGatewayConnect({
      auth: withOidc(),
      req: request(cookie),
      browserOriginPolicy: {
        origin: "https://attacker.example.test",
        requestHost: "gateway.example.test",
      },
    });
    expect(result).toEqual({ ok: false, reason: "origin_not_allowed" });
  });

  it("never admits the cookie on the general HTTP API surface", async () => {
    const { cookie } = sessionCookie();
    const result = await authorizeHttpGatewayConnect({ auth: withOidc(), req: request(cookie) });
    expect(result.ok).toBe(false);
  });
});
