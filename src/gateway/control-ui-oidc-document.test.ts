import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { escapeHtml } from "../shared/html-escape.js";
import { ensureCanonicalUserProfileForEmail } from "../state/user-profile-writes.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveGatewayAuth } from "./auth.js";
import { CONTROL_UI_OIDC_SIGN_IN_ATTRIBUTE } from "./control-ui-bootstrap-contract.js";
import {
  CONTROL_UI_OIDC_SESSION_COOKIE,
  issueControlUiOidcSession,
  resetControlUiOidcSessionsForTest,
} from "./control-ui-oidc-session.js";
import { handleControlUiHttpRequest } from "./control-ui.js";
import { createRequest, createResponse } from "./server-http.test-harness.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const host = "gateway.example.test";
const email = "avery@example.test";
const clientSecret = "client-secret-value-for-document-tests";

function config(issuer: string | null): OpenClawConfig {
  return {
    gateway: {
      auth: {
        mode: "token",
        token: "gateway-token-for-oidc-document-tests",
        ...(issuer ? { oidc: { issuer, clientId: "control-ui-client", clientSecret } } : {}),
      },
      controlUi: { allowedOrigins: ["https://" + host] },
      roles: { default: "member", definitions: { member: { sessions: { others: "none" } } } },
    },
  } as unknown as OpenClawConfig;
}

async function get(cfg: OpenClawConfig, url: string, headers: Record<string, string> = {}) {
  const root = dirs.make("oidc-document-");
  fs.writeFileSync(path.join(root, "index.html"), "<html><head></head><body></body></html>");
  const req = createRequest({
    path: url,
    host,
    remoteAddress: "203.0.113.7",
    headers: { origin: "https://" + host, "sec-fetch-site": "same-origin", ...headers },
  });
  const response = createResponse(req);
  await handleControlUiHttpRequest(req, response.res, {
    basePath: "/control",
    root: { kind: "resolved", path: root },
    config: cfg,
    getRuntimeConfig: () => cfg,
    auth: resolveGatewayAuth({ authConfig: cfg.gateway!.auth }),
  });
  return { status: response.res.statusCode, body: response.getBody() };
}

describe("Control UI document with OpenID Connect sign-in", () => {
  it("names only the start route and the provider's brand to an anonymous browser", async () => {
    const document = await get(config("https://accounts.google.com"), "/control/");
    expect(document.status).toBe(200);
    const entry = JSON.stringify({ startPath: "/control/auth/oidc/start", provider: "google" });
    expect(document.body).toContain(
      CONTROL_UI_OIDC_SIGN_IN_ATTRIBUTE + '="' + escapeHtml(entry) + '"',
    );
    expect(document.body).not.toContain("control-ui-client");
    expect(document.body).not.toContain(clientSecret);
    expect(document.body).not.toContain("accounts.google.com");
  });

  it("labels any other issuer as a generic provider", async () => {
    const document = await get(config("https://login.example.test"), "/control/");
    expect(document.body).toContain(escapeHtml('"provider":"oidc"'));
  });

  it("serves no sign-in entry without gateway.auth.oidc", async () => {
    const document = await get(config(null), "/control/");
    expect(document.status).toBe(200);
    expect(document.body).not.toContain(CONTROL_UI_OIDC_SIGN_IN_ATTRIBUTE);
  });

  it("gives the sign-out route only to a request an OpenID Connect session admitted", async () => {
    resetControlUiOidcSessionsForTest();
    await withOpenClawTestState({ label: "oidc-document-sign-out" }, async () => {
      const cfg = config("https://accounts.google.com");
      setRuntimeConfigSnapshot(cfg);
      await ensureCanonicalUserProfileForEmail(email);
      const { token } = issueControlUiOidcSession({
        issuer: "https://accounts.google.com",
        clientId: "control-ui-client",
        subject: "subject-123",
        email,
      });
      const signedIn = await get(cfg, "/control/control-ui-config.json", {
        cookie: CONTROL_UI_OIDC_SESSION_COOKIE + "=" + token,
      });
      expect(signedIn.status, signedIn.body).toBe(200);
      expect(JSON.parse(signedIn.body)).toMatchObject({
        oidcSignOutPath: "/control/auth/oidc/signout",
      });
      const tokenAuthed = await get(cfg, "/control/control-ui-config.json", {
        authorization: "Bearer gateway-token-for-oidc-document-tests",
      });
      expect(tokenAuthed.status, tokenAuthed.body).toBe(200);
      expect(JSON.parse(tokenAuthed.body)).not.toHaveProperty("oidcSignOutPath");
    });
  });
});
