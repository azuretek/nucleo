// @vitest-environment node
/**
 * Núcleo: a native app's embedded Control UI asks for its descriptor's scopes,
 * but a device paired with a Núcleo app code (device.pair.setupCode with
 * bootstrapProfile "control-ui") holds only the bounded handoff grant. On every
 * connect after the code is redeemed the page signs in with that device's stored
 * token, and it must ask for no more than the device holds: asking for
 * operator.admin there is a scope upgrade, which the gateway answers "pairing
 * required", and the app falls back to its token screen. An approved upgrade
 * (the Devices page) widens the stored grant, and the same connect then asks for
 * the wider set. A shared gateway token still asks for the full descriptor.
 */
import { selectGatewayConnectAuth } from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { roleScopesAllow } from "../../../src/shared/operator-scope-compat.js";

vi.mock("../lib/nodes/index.ts", () => ({
  loadDeviceAuthToken: vi.fn(() => null),
  loadOrCreateDeviceIdentity: vi.fn(async () => ({
    deviceId: "device-app",
    publicKey: "AA",
    privateKey: "AA",
  })),
  signDevicePayload: vi.fn(async () => "signature"),
}));

const { buildBrowserGatewayConnectPlan } = await import("./gateway-connect-plan.ts");

// The Núcleo app's native descriptor scopes (core/spec/native-control-auth.json).
const APP_DESCRIPTOR_SCOPES = [
  "operator.admin",
  "operator.read",
  "operator.write",
  "operator.approvals",
  "operator.questions",
  "operator.pairing",
];
// What a Núcleo app pairing code grants (BOOTSTRAP_HANDOFF_OPERATOR_SCOPES).
const CODE_GRANT = [
  "operator.approvals",
  "operator.questions",
  "operator.read",
  "operator.talk.secrets",
  "operator.write",
];

async function planFor(params: { token?: string; stored?: { token: string; scopes: string[] } }) {
  const opts = {
    url: "wss://gateway.example.test",
    clientName: "openclaw-ios" as const,
    mode: "ui" as const,
    platform: "ios",
    deviceFamily: "iPhone",
    scopes: [...APP_DESCRIPTOR_SCOPES],
    ...(params.token ? { token: params.token } : {}),
  };
  return buildBrowserGatewayConnectPlan({
    opts,
    connectNonce: "nonce",
    connectChallengeTs: 1_700_000_000_000,
    generation: 1,
    serverCapabilities: [],
    nativeSignal: new AbortController().signal,
    selectAuth: () =>
      selectGatewayConnectAuth({
        token: opts.token,
        storedToken: params.stored?.token,
        storedScopes: params.stored?.scopes,
        preferBootstrapToken: true,
      }),
  });
}

describe("native app Control UI on a code-paired device", () => {
  beforeEach(() => {
    vi.stubGlobal("navigator", { platform: "iPhone", userAgent: "test", language: "en-US" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks for no more than the bounded grant the device holds", async () => {
    const plan = await planFor({ stored: { token: "device-token", scopes: CODE_GRANT } });
    expect(plan.params.auth?.deviceToken).toBe("device-token");
    expect(plan.params.scopes).not.toContain("operator.admin");
    expect(plan.params.scopes).not.toContain("operator.pairing");
    expect(
      roleScopesAllow({
        role: "operator",
        requestedScopes: plan.params.scopes ?? [],
        allowedScopes: CODE_GRANT,
      }),
    ).toBe(true);
    expect(plan.params.scopes).toEqual(
      expect.arrayContaining([
        "operator.read",
        "operator.write",
        "operator.approvals",
        "operator.questions",
      ]),
    );
  });

  it("does not widen an explicitly empty stored grant", async () => {
    const plan = await planFor({ stored: { token: "device-token", scopes: [] } });
    expect(plan.params.scopes).toEqual([]);
  });

  it("asks for the wider set once an approved upgrade widened the stored grant", async () => {
    const plan = await planFor({
      stored: {
        token: "device-token",
        scopes: [...CODE_GRANT, "operator.admin", "operator.pairing"],
      },
    });
    expect(plan.params.scopes).toEqual(APP_DESCRIPTOR_SCOPES);
  });

  it("still asks for the full descriptor on a shared gateway token", async () => {
    const plan = await planFor({
      token: "shared-token",
      stored: { token: "device-token", scopes: CODE_GRANT },
    });
    expect(plan.params.auth?.token).toBe("shared-token");
    expect(plan.params.scopes).toEqual(APP_DESCRIPTOR_SCOPES);
  });
});
