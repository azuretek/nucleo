import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  beginControlUiOidcSignIn,
  completeControlUiOidcSignIn,
  resetControlUiOidcStateForTest,
  verifyControlUiOidcIdToken,
} from "./control-ui-oidc.js";

const issuer = "https://accounts.example.test";
const clientId = "control-ui-client";
const provider = { issuer, clientId, clientSecret: "client-secret-value" };
const redirectUri = "https://gateway.example.test/auth/oidc/callback";
const kid = "provider-key";
const providerKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const strangerKey = generateKeyPairSync("rsa", { modulusLength: 2048 });

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function idToken(payload: Record<string, unknown>, options?: { key?: KeyObject; alg?: string }) {
  const signed = `${encode({ alg: options?.alg ?? "RS256", kid })}.${encode(payload)}`;
  const signature = sign("RSA-SHA256", Buffer.from(signed), options?.key ?? providerKey.privateKey);
  return `${signed}.${signature.toString("base64url")}`;
}

function claims(nonce: string, overrides: Record<string, unknown> = {}) {
  return {
    iss: issuer,
    aud: clientId,
    sub: "subject-123",
    email: "Avery@Example.test",
    email_verified: true,
    exp: Math.floor(Date.now() / 1000) + 300,
    iat: Math.floor(Date.now() / 1000),
    nonce,
    ...overrides,
  };
}

type TokenRequest = { body: URLSearchParams };
let tokenRequests: TokenRequest[];
let issueToken: (nonce: string) => string;
let discoveryIssuer: string;

beforeEach(() => {
  resetControlUiOidcStateForTest();
  tokenRequests = [];
  discoveryIssuer = issuer;
  issueToken = (nonce) => idToken(claims(nonce));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${issuer}/.well-known/openid-configuration`) {
        return Response.json({
          issuer: discoveryIssuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
        });
      }
      if (url === `${issuer}/jwks`) {
        return Response.json({
          keys: [{ ...providerKey.publicKey.export({ format: "jwk" }), kid, use: "sig" }],
        });
      }
      if (url === `${issuer}/token` && init?.method === "POST") {
        const body = new URLSearchParams(await new Response(init.body).text());
        tokenRequests.push({ body });
        const pendingNonce = pendingNonces.get(body.get("code") ?? "");
        return Response.json({ id_token: issueToken(pendingNonce ?? "") });
      }
      return new Response(null, { status: 404 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// The fake provider learns each sign-in's nonce from the authorization URL,
// the way a real provider does, and hands it back in the ID token for that code.
const pendingNonces = new Map<string, string>();

async function startSignIn(code = "auth-code") {
  const started = await beginControlUiOidcSignIn({ provider, redirectUri, returnTo: "/" });
  const url = new URL(started.authorizationUrl);
  pendingNonces.set(code, url.searchParams.get("nonce") ?? "");
  return { ...started, url, code };
}

describe("Control UI OIDC sign-in", () => {
  it("sends the browser to the provider with PKCE S256, state and nonce", async () => {
    const { url, state } = await startSignIn();
    expect(url.origin + url.pathname).toBe(`${issuer}/authorize`);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe(clientId);
    expect(url.searchParams.get("redirect_uri")).toBe(redirectUri);
    expect(url.searchParams.get("scope")).toBe("openid email profile");
    expect(url.searchParams.get("state")).toBe(state);
    expect(url.searchParams.get("nonce")).toMatch(/^[\w-]{43}$/u);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("admits a verified email and proves the code verifier matches the challenge", async () => {
    const { url, state, code } = await startSignIn();
    const identity = await completeControlUiOidcSignIn({
      provider,
      state,
      browserState: state,
      code,
    });
    expect(identity).toEqual({
      issuer,
      subject: "subject-123",
      email: "avery@example.test",
      returnTo: "/",
    });
    const [request] = tokenRequests;
    expect(request?.body.get("grant_type")).toBe("authorization_code");
    expect(request?.body.get("client_secret")).toBe(provider.clientSecret);
    expect(request?.body.get("redirect_uri")).toBe(redirectUri);
    const verifier = request?.body.get("code_verifier") ?? "";
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(
      url.searchParams.get("code_challenge"),
    );
  });

  it("refuses a callback whose state the gateway never issued", async () => {
    await startSignIn();
    await expect(
      completeControlUiOidcSignIn({ provider, state: "forged", browserState: "forged", code: "c" }),
    ).rejects.toMatchObject({ reason: "state_mismatch" });
    expect(tokenRequests).toHaveLength(0);
  });

  it("refuses a callback the browser did not start", async () => {
    const { state, code } = await startSignIn();
    await expect(
      completeControlUiOidcSignIn({ provider, state, browserState: "another-browser", code }),
    ).rejects.toMatchObject({ reason: "state_mismatch" });
    expect(tokenRequests).toHaveLength(0);
  });

  it("refuses a replayed callback", async () => {
    const { state, code } = await startSignIn();
    await completeControlUiOidcSignIn({ provider, state, browserState: state, code });
    await expect(
      completeControlUiOidcSignIn({ provider, state, browserState: state, code }),
    ).rejects.toMatchObject({ reason: "state_mismatch" });
    expect(tokenRequests).toHaveLength(1);
  });

  it("refuses a state that has outlived the sign-in window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { state, code } = await startSignIn();
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await expect(
        completeControlUiOidcSignIn({ provider, state, browserState: state, code }),
      ).rejects.toMatchObject({ reason: "state_mismatch" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses an ID token for another sign-in's nonce", async () => {
    issueToken = () => idToken(claims("someone-elses-nonce"));
    const { state, code } = await startSignIn();
    await expect(
      completeControlUiOidcSignIn({ provider, state, browserState: state, code }),
    ).rejects.toMatchObject({ reason: "nonce_mismatch" });
  });

  it("refuses a discovery document that names another issuer", async () => {
    discoveryIssuer = "https://impostor.example.test";
    await expect(
      beginControlUiOidcSignIn({ provider, redirectUri, returnTo: "/" }),
    ).rejects.toMatchObject({ reason: "provider_unavailable" });
  });
});

describe("Control UI OIDC ID token verification", () => {
  const nonce = "expected-nonce";
  const check = (token: string) =>
    verifyControlUiOidcIdToken({ idToken: token, issuer, clientId, nonce });

  it("accepts a token signed by the provider for this client", async () => {
    await expect(check(idToken(claims(nonce)))).resolves.toMatchObject({
      email: "avery@example.test",
      subject: "subject-123",
    });
  });

  it.each([
    [
      "a forged signature",
      () => idToken(claims(nonce), { key: strangerKey.privateKey }),
      "signature_invalid",
    ],
    [
      "an unsigned token",
      () => `${encode({ alg: "none", kid })}.${encode(claims(nonce))}.`,
      "id_token_invalid",
    ],
    [
      "the wrong audience",
      () => idToken(claims(nonce, { aud: "another-client" })),
      "audience_mismatch",
    ],
    [
      "this client among several audiences without azp",
      () => idToken(claims(nonce, { aud: [clientId, "another-client"] })),
      "audience_mismatch",
    ],
    [
      "the wrong issuer",
      () => idToken(claims(nonce, { iss: "https://other.example.test" })),
      "issuer_mismatch",
    ],
    [
      "an expired token",
      () => idToken(claims(nonce, { exp: Math.floor(Date.now() / 1000) - 120 })),
      "token_expired",
    ],
    ["a token without exp", () => idToken(claims(nonce, { exp: undefined })), "token_expired"],
    ["a mismatched nonce", () => idToken(claims("other-nonce")), "nonce_mismatch"],
    [
      "an unverified email",
      () => idToken(claims(nonce, { email_verified: false })),
      "email_unverified",
    ],
    [
      "email_verified sent as a string",
      () => idToken(claims(nonce, { email_verified: "true" })),
      "email_unverified",
    ],
    ["no email", () => idToken(claims(nonce, { email: undefined })), "email_unverified"],
  ])("refuses %s", async (_name, token, reason) => {
    await expect(check(token())).rejects.toMatchObject({ reason });
  });

  it("accepts this client among several audiences when azp names it", async () => {
    await expect(
      check(idToken(claims(nonce, { aud: [clientId, "another-client"], azp: clientId }))),
    ).resolves.toMatchObject({ email: "avery@example.test" });
  });
});
