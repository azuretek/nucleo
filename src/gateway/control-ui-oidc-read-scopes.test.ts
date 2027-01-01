import { describe, expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { ensureCanonicalUserProfileForEmail } from "../state/user-profile-writes.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveGatewayAuth } from "./auth.js";
import {
  CONTROL_UI_OIDC_SESSION_COOKIE,
  issueControlUiOidcSession,
  resetControlUiOidcSessionsForTest,
} from "./control-ui-oidc-session.js";
import { authorizeControlUiReadRequestOrReply } from "./http-auth-utils.js";
import { createRequest, createResponse } from "./server-http.test-harness.js";

const host = "gateway.example.test";
const email = "avery@example.test";
const oidc = {
  issuer: "https://accounts.example.test",
  clientId: "control-ui-client",
  clientSecret: "client-secret-value",
};

function config(roles: Record<string, unknown> | undefined): OpenClawConfig {
  return {
    gateway: {
      auth: { mode: "token", token: "gateway-token-for-oidc-tests", oidc },
      controlUi: { allowedOrigins: ["https://" + host] },
      ...(roles ? { roles } : {}),
    },
  } as unknown as OpenClawConfig;
}

async function readAs(cfg: OpenClawConfig) {
  setRuntimeConfigSnapshot(cfg);
  const profile = await ensureCanonicalUserProfileForEmail(email);
  const { token } = issueControlUiOidcSession({
    issuer: oidc.issuer,
    clientId: oidc.clientId,
    subject: "subject-123",
    email,
  });
  const req = createRequest({
    path: "/__openclaw__/assistant-media",
    host,
    remoteAddress: "203.0.113.7",
    headers: {
      cookie: CONTROL_UI_OIDC_SESSION_COOKIE + "=" + token,
      origin: "https://" + host,
      "sec-fetch-site": "same-origin",
    },
  });
  const response = createResponse(req);
  const auth = resolveGatewayAuth({ authConfig: cfg.gateway!.auth });
  const result = await authorizeControlUiReadRequestOrReply({
    req,
    res: response.res,
    auth,
    cfg,
    // The Control UI document and bootstrap read authorize as a session listing.
    requiredOperatorMethod: "sessions.list",
  });
  return {
    profileId: profile.id,
    result,
    status: response.res.statusCode,
    body: response.getBody(),
  };
}

describe("Control UI reads through an OpenID Connect session", () => {
  it("takes its permissions from the person's gateway.roles role", async () => {
    resetControlUiOidcSessionsForTest();
    await withOpenClawTestState({ label: "oidc-read-role" }, async () => {
      const { profileId, result, status, body } = await readAs(
        config({
          default: "member",
          definitions: { member: { sessions: { others: "none" } } },
        }),
      );
      expect(result, status + " " + body).toMatchObject({
        authMethod: "oidc-session",
        operatorScopes: ["operator.sessions.read"],
        authenticatedUserProfile: { profileId },
      });
    });
  });

  it("grants nothing when the role allows no scopes", async () => {
    resetControlUiOidcSessionsForTest();
    await withOpenClawTestState({ label: "oidc-read-no-scopes" }, async () => {
      const { result, status, body } = await readAs(
        config({
          default: "locked",
          definitions: { locked: { sessions: { others: "none" }, scopes: [] } },
        }),
      );
      expect(result).toBeNull();
      expect(status).toBe(403);
      expect(body).toContain("MISSING_SCOPE");
    });
  });

  it("grants nothing once gateway.roles no longer names a role", async () => {
    resetControlUiOidcSessionsForTest();
    await withOpenClawTestState({ label: "oidc-read-no-role" }, async () => {
      const { result, status, body } = await readAs(config(undefined));
      expect(result).toBeNull();
      expect(status).toBe(403);
      expect(body).toContain("MISSING_SCOPE");
    });
  });
});
