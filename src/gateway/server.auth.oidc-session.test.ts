import path from "node:path";
import { expect, test } from "vitest";
import type { HelloOk } from "../../packages/gateway-protocol/src/schema/frames.js";
import type { UsersSelfResult } from "../../packages/gateway-protocol/src/schema/users.js";
import type { GatewayOperatorRolesConfig } from "../config/types.gateway.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import {
  CONTROL_UI_OIDC_SESSION_COOKIE,
  issueControlUiOidcSession,
  revokeControlUiOidcSession,
} from "./control-ui-oidc-session.js";
import {
  BROWSER_ORIGIN,
  configureBrowserAuth,
  connectReq,
  CONTROL_UI_CLIENT,
  installGatewayTestHooks,
  openWs,
  rpcReq,
  withGatewayServer,
} from "./server.auth.test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const issuer = "https://accounts.example.test";
const clientId = "control-ui-client";
const email = "avery@example.test";
const roles: GatewayOperatorRolesConfig = {
  default: "member",
  definitions: {
    member: { sessions: { others: "none" }, agents: "*", scopes: ["operator.read"] },
  },
};

async function configure() {
  await configureBrowserAuth(
    {
      mode: "token",
      token: "gateway-token-for-oidc-tests",
      oidc: { issuer, clientId, clientSecret: "client-secret-value" },
    },
    { roles },
  );
}

function signIn() {
  return issueControlUiOidcSession({ issuer, clientId, subject: "subject-123", email }).token;
}

async function connectWithSession(port: number, session: string, deviceIdentityPath?: string) {
  const ws = await openWs(port, {
    origin: BROWSER_ORIGIN,
    cookie: CONTROL_UI_OIDC_SESSION_COOKIE + "=" + session,
  });
  const connected = await connectReq(ws, {
    prePairDevice: true,
    ...(deviceIdentityPath ? { deviceIdentityPath } : {}),
    client: CONTROL_UI_CLIENT,
    browserOrigin: BROWSER_ORIGIN,
    skipDefaultAuth: true,
    scopes: ["operator.read", "operator.write"],
  });
  return { ws, connected };
}

test("a signed-in person's WebSocket carries their profile and role", async () => {
  await configure();
  const person = ensureProfileForEmail(email);
  const session = signIn();
  await withGatewayServer(async ({ port }) => {
    const { ws, connected } = await connectWithSession(port, session);
    expect(connected.ok, JSON.stringify(connected.error)).toBe(true);
    // The role caps the device's requested scopes: operator.write is not granted.
    expect((connected.payload as HelloOk | undefined)?.auth?.scopes).toEqual(["operator.read"]);
    const self = await rpcReq<UsersSelfResult>(ws, "users.self");
    expect(self.ok, JSON.stringify(self.error)).toBe(true);
    expect(self.payload?.profile.id).toBe(person.id);
    ws.close();
  });
});

test("a revoked session is refused on the WebSocket", async () => {
  await configure();
  ensureProfileForEmail(email);
  const session = signIn();
  expect(revokeControlUiOidcSession(session)).toBe(true);
  await withGatewayServer(async ({ port }) => {
    const { ws, connected } = await connectWithSession(port, session);
    expect(connected.ok).toBe(false);
    ws.close();
  });
});

test("a device token paired under a session works only beside that live session", async () => {
  await configure();
  ensureProfileForEmail(email);
  ensureProfileForEmail("blake@example.test");
  const session = signIn();
  const otherSession = issueControlUiOidcSession({
    issuer,
    clientId,
    subject: "subject-456",
    email: "blake@example.test",
  }).token;
  const deviceIdentityPath = path.join(
    process.env.OPENCLAW_STATE_DIR!,
    "oidc-device",
    "client",
    "credentials.sqlite",
  );
  await withGatewayServer(async ({ port }) => {
    const first = await connectWithSession(port, session, deviceIdentityPath);
    expect(first.connected.ok, JSON.stringify(first.connected.error)).toBe(true);
    const deviceToken = (first.connected.payload as HelloOk | undefined)?.auth?.deviceToken;
    expect(deviceToken).toMatch(/^person\./);
    first.ws.close();
    const reconnect = async (cookie?: string) => {
      const ws = await openWs(port, {
        origin: BROWSER_ORIGIN,
        ...(cookie ? { cookie: CONTROL_UI_OIDC_SESSION_COOKIE + "=" + cookie } : {}),
      });
      const connected = await connectReq(ws, {
        client: CONTROL_UI_CLIENT,
        browserOrigin: BROWSER_ORIGIN,
        skipDefaultAuth: true,
        deviceIdentityPath,
        deviceToken,
        scopes: ["operator.read"],
      });
      ws.close();
      return connected;
    };
    // Beside its own live session the paired token reconnects.
    expect(await reconnect(session)).toMatchObject({
      ok: true,
      payload: { auth: { method: "device-token" } },
    });
    // Copied out of the browser, the token alone is not a sign-in.
    expect((await reconnect()).ok).toBe(false);
    // Nor beside someone else's session.
    expect((await reconnect(otherSession)).ok).toBe(false);
    // Signing out ends it.
    expect(revokeControlUiOidcSession(session)).toBe(true);
    expect((await reconnect(session)).ok).toBe(false);
    expect((await reconnect()).ok).toBe(false);
  });
});
