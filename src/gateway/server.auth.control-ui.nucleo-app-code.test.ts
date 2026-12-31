/**
 * Núcleo app pairing code: a short-lived, single-use code that pairs one
 * Control UI operator device, minted by device.pair.setupCode with
 * bootstrapProfile "control-ui" and redeemed by the browser Control UI or by a
 * native app's embedded Control UI (client mode "ui").
 */
import { describe, expect, test } from "vitest";
import {
  createOperatorIdentityFixture,
  startProxiedControlUiServer,
} from "./server.auth.control-ui.fixtures.test-support.js";
import {
  connectReq,
  CONTROL_UI_CLIENT,
  installGatewayTestHooks,
  openWs,
  restoreGatewayToken,
  rpcReq,
  testState,
} from "./server.auth.test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

await Promise.all([
  import("./server.js"),
  import("../infra/device-bootstrap.js"),
  import("../infra/device-identity.js"),
  import("../infra/device-pairing.js"),
]);

// The Núcleo iOS app's embedded Control UI, as its native descriptor presents it.
const NATIVE_APP_UI_CLIENT = {
  id: "openclaw-ios",
  version: "1.0.0",
  platform: "ios",
  mode: "ui",
  deviceFamily: "iPhone",
} as const;

// A remote browser-origin connection through the trusted proxy, so no
// same-host or local-network approval can stand in for the code.
const REMOTE_PAGE_HEADERS = {
  origin: "https://localhost",
  "x-forwarded-for": "203.0.113.71",
} as const;

async function mintAppPairingCode(port: number) {
  const { decodePairingSetupCode } = await import("../pairing/setup-code.js");
  const owner = await openWs(port);
  try {
    expect((await connectReq(owner, { scopes: ["operator.admin"], prePairDevice: true })).ok).toBe(
      true,
    );
    const setup = await rpcReq<{
      setupCode: string;
      setupId: string;
      expiresAtMs: number;
      access: string;
      gatewayUrl: string;
    }>(owner, "device.pair.setupCode", {
      bootstrapProfile: "control-ui",
      includeQr: false,
      publicUrl: "ws://127.0.0.1:" + port,
    });
    expect(setup.ok, setup.error?.message).toBe(true);
    const payload = setup.payload;
    if (!payload?.setupCode) {
      throw new Error("expected an app pairing code");
    }
    return { ...payload, decoded: decodePairingSetupCode(payload.setupCode) };
  } finally {
    owner.close();
  }
}

describe("Núcleo app pairing code", () => {
  test("a native app UI client pairs with a bounded control-ui code and no approval", async () => {
    const { issueDeviceBootstrapToken } = await import("../infra/device-bootstrap.js");
    const { getPairedDevice, listDevicePairing } = await import("../infra/device-pairing.js");
    const { BOOTSTRAP_HANDOFF_OPERATOR_SCOPES } =
      await import("../shared/device-bootstrap-profile.js");
    testState.gatewayControlUi = { allowedOrigins: ["https://localhost"] };
    const { server, port, prevToken } = await startProxiedControlUiServer("secret");
    const { identityPath, identity } =
      await createOperatorIdentityFixture("nucleo-app-code-native-");
    try {
      const issued = await issueDeviceBootstrapToken({
        profile: {
          roles: ["operator"],
          scopes: BOOTSTRAP_HANDOFF_OPERATOR_SCOPES,
          purpose: "control-ui",
        },
      });
      const ws = await openWs(port, REMOTE_PAGE_HEADERS);
      const initial = await connectReq(ws, {
        skipDefaultAuth: true,
        bootstrapToken: issued.token,
        role: "operator",
        scopes: [...BOOTSTRAP_HANDOFF_OPERATOR_SCOPES],
        client: NATIVE_APP_UI_CLIENT,
        deviceIdentityPath: identityPath,
      });
      expect(initial.ok, initial.error?.message).toBe(true);
      const auth = (initial.payload as { auth?: { scopes?: string[]; deviceToken?: string } })
        ?.auth;
      expect(auth?.scopes).toEqual([...BOOTSTRAP_HANDOFF_OPERATOR_SCOPES]);
      expect(auth?.scopes).not.toContain("operator.admin");
      expect(auth?.scopes).not.toContain("operator.pairing");
      const admin = await rpcReq(ws, "exec.approvals.get", {});
      expect(admin.ok).toBe(false);
      expect(admin.error?.message ?? "").toContain("missing scope");
      ws.close();
      expect(
        (await listDevicePairing()).pending.filter((entry) => entry.deviceId === identity.deviceId),
      ).toEqual([]);
      const paired = await getPairedDevice(identity.deviceId);
      expect(paired?.approvedScopes).toEqual([...BOOTSTRAP_HANDOFF_OPERATOR_SCOPES]);
      expect(paired?.clientId).toBe("openclaw-ios");
    } finally {
      await server.close();
      restoreGatewayToken(prevToken);
    }
  });

  test("device.pair.setupCode mints a code that pairs once, expires within ten minutes and reports completion", async () => {
    const { getPairedDevice } = await import("../infra/device-pairing.js");
    const { BOOTSTRAP_HANDOFF_OPERATOR_SCOPES } =
      await import("../shared/device-bootstrap-profile.js");
    testState.gatewayControlUi = { allowedOrigins: ["https://localhost"] };
    const { server, port, prevToken } = await startProxiedControlUiServer("secret");
    const first = await createOperatorIdentityFixture("nucleo-app-code-first-");
    const second = await createOperatorIdentityFixture("nucleo-app-code-second-");
    try {
      const before = Date.now();
      const code = await mintAppPairingCode(port);
      expect(code.access).toBe("control-ui");
      expect(code.decoded.url).toBe("ws://127.0.0.1:" + port);
      expect(code.expiresAtMs).toBeGreaterThan(before);
      expect(code.expiresAtMs - before).toBeLessThanOrEqual(10 * 60 * 1000 + 5_000);
      // The code carries the bootstrap token and never the gateway's own secret.
      expect(JSON.stringify(code.decoded)).not.toContain("secret");

      const ws = await openWs(port, REMOTE_PAGE_HEADERS);
      const paired = await connectReq(ws, {
        skipDefaultAuth: true,
        bootstrapToken: code.decoded.bootstrapToken,
        role: "operator",
        scopes: [...BOOTSTRAP_HANDOFF_OPERATOR_SCOPES],
        client: NATIVE_APP_UI_CLIENT,
        deviceIdentityPath: first.identityPath,
      });
      expect(paired.ok, paired.error?.message).toBe(true);
      ws.close();
      expect((await getPairedDevice(first.identity.deviceId))?.approvedScopes).toEqual([
        ...BOOTSTRAP_HANDOFF_OPERATOR_SCOPES,
      ]);

      // Single use: the same code cannot pair a second device.
      const replay = await openWs(port, REMOTE_PAGE_HEADERS);
      const replayed = await connectReq(replay, {
        skipDefaultAuth: true,
        bootstrapToken: code.decoded.bootstrapToken,
        role: "operator",
        scopes: [...BOOTSTRAP_HANDOFF_OPERATOR_SCOPES],
        client: NATIVE_APP_UI_CLIENT,
        deviceIdentityPath: second.identityPath,
      });
      expect(replayed.ok).toBe(false);
      replay.close();
      expect(await getPairedDevice(second.identity.deviceId)).toBeNull();

      const owner = await openWs(port);
      expect(
        (await connectReq(owner, { scopes: ["operator.admin"], prePairDevice: true })).ok,
      ).toBe(true);
      const status = await rpcReq<{ completion?: { access?: string; deviceId?: string } }>(
        owner,
        "device.pair.setupStatus",
        { setupId: code.setupId },
      );
      owner.close();
      expect(status.ok, status.error?.message).toBe(true);
      expect(status.payload?.completion?.access).toBe("control-ui");
      expect(status.payload?.completion?.deviceId).toBe(first.identity.deviceId);
    } finally {
      await server.close();
      restoreGatewayToken(prevToken);
    }
  });

  test("the browser Control UI redeems the same code", async () => {
    const { BOOTSTRAP_HANDOFF_OPERATOR_SCOPES } =
      await import("../shared/device-bootstrap-profile.js");
    testState.gatewayControlUi = { allowedOrigins: ["https://localhost"] };
    const { server, port, prevToken } = await startProxiedControlUiServer("secret");
    const { identityPath } = await createOperatorIdentityFixture("nucleo-app-code-browser-");
    try {
      const code = await mintAppPairingCode(port);
      const ws = await openWs(port, REMOTE_PAGE_HEADERS);
      const result = await connectReq(ws, {
        skipDefaultAuth: true,
        bootstrapToken: code.decoded.bootstrapToken,
        role: "operator",
        scopes: [...BOOTSTRAP_HANDOFF_OPERATOR_SCOPES],
        client: CONTROL_UI_CLIENT,
        deviceIdentityPath: identityPath,
      });
      expect(result.ok, result.error?.message).toBe(true);
      ws.close();
    } finally {
      await server.close();
      restoreGatewayToken(prevToken);
    }
  });

  test("the code is not a gateway token and grants no more than its bounded pairing", async () => {
    const { BOOTSTRAP_HANDOFF_OPERATOR_SCOPES } =
      await import("../shared/device-bootstrap-profile.js");
    testState.gatewayControlUi = { allowedOrigins: ["https://localhost"] };
    const { server, port, prevToken } = await startProxiedControlUiServer("secret");
    const asToken = await createOperatorIdentityFixture("nucleo-app-code-as-token-");
    const wider = await createOperatorIdentityFixture("nucleo-app-code-wider-");
    try {
      const code = await mintAppPairingCode(port);
      const tokenWs = await openWs(port, REMOTE_PAGE_HEADERS);
      const presentedAsToken = await connectReq(tokenWs, {
        token: code.decoded.bootstrapToken,
        role: "operator",
        scopes: [...BOOTSTRAP_HANDOFF_OPERATOR_SCOPES],
        client: NATIVE_APP_UI_CLIENT,
        deviceIdentityPath: asToken.identityPath,
      });
      expect(presentedAsToken.ok).toBe(false);
      tokenWs.close();

      // Asking for admin or pairing scopes with the code is refused outright.
      const widerWs = await openWs(port, REMOTE_PAGE_HEADERS);
      const askedForMore = await connectReq(widerWs, {
        skipDefaultAuth: true,
        bootstrapToken: code.decoded.bootstrapToken,
        role: "operator",
        scopes: [...BOOTSTRAP_HANDOFF_OPERATOR_SCOPES, "operator.admin", "operator.pairing"],
        client: NATIVE_APP_UI_CLIENT,
        deviceIdentityPath: wider.identityPath,
      });
      expect(askedForMore.ok).toBe(false);
      widerWs.close();
    } finally {
      await server.close();
      restoreGatewayToken(prevToken);
    }
  });

  test("a native app UI operator still needs approval for a mobile setup code", async () => {
    const { issueDeviceBootstrapToken } = await import("../infra/device-bootstrap.js");
    const { getPairedDevice } = await import("../infra/device-pairing.js");
    const { BOOTSTRAP_HANDOFF_OPERATOR_SCOPES, FULL_ACCESS_PAIRING_SETUP_BOOTSTRAP_PROFILE } =
      await import("../shared/device-bootstrap-profile.js");
    testState.gatewayControlUi = { allowedOrigins: ["https://localhost"] };
    const { server, port, prevToken } = await startProxiedControlUiServer("secret");
    const { identityPath, identity } = await createOperatorIdentityFixture(
      "nucleo-app-code-mobile-profile-",
    );
    try {
      const issued = await issueDeviceBootstrapToken({
        profile: FULL_ACCESS_PAIRING_SETUP_BOOTSTRAP_PROFILE,
      });
      const ws = await openWs(port, REMOTE_PAGE_HEADERS);
      const result = await connectReq(ws, {
        skipDefaultAuth: true,
        bootstrapToken: issued.token,
        role: "operator",
        scopes: [...BOOTSTRAP_HANDOFF_OPERATOR_SCOPES],
        client: NATIVE_APP_UI_CLIENT,
        deviceIdentityPath: identityPath,
      });
      expect(result.ok).toBe(false);
      expect(result.error?.message ?? "").toContain("pairing required");
      ws.close();
      expect(await getPairedDevice(identity.deviceId)).toBeNull();
    } finally {
      await server.close();
      restoreGatewayToken(prevToken);
    }
  });
});
