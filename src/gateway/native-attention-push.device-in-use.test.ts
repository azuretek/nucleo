import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { NOTIFICATION_DELIVERY_PREFERENCES_KEY } from "../infra/notification-delivery-preferences.js";
import { upsertNativePushRegistration, type NativePushRegistration } from "../infra/push-native.js";
import { WEB_PUSH_USER_PREFERENCES_KEY } from "../infra/push-web-preferences.js";
import { resolveAssistantIdentity } from "./assistant-identity.js";
import type { AttentionPresenceReport } from "./attention-presence.js";
import { createNativeAttentionPushDestination } from "./native-attention-push.js";
import { resolveEventNotificationIntent, type NotificationIntent } from "./notification-intent.js";
import type { GatewayClient } from "./server-methods/client-types.js";

const mocks = vi.hoisted(() => ({
  preferences: new Map<string, Map<string, unknown>>(),
  sessions: new Map<string, unknown>(),
  paired: [] as unknown[],
  logs: [] as Array<{ message: string; meta: Record<string, unknown> }>,
}));

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const logger = actual.createSubsystemLogger(name);
      if (name !== "gateway/native-push") {
        return logger;
      }
      const capture = (message: string, meta?: Record<string, unknown>) => {
        mocks.logs.push({ message, meta: meta ?? {} });
      };
      return { ...logger, info: capture, warn: capture, error: capture };
    },
  };
});
// mock-isolation: profiles come from the test table, not the shared state database.
vi.mock("../state/user-profile-list.js", () => ({
  prepareUserProfileCatalog: async () => ({
    readCurrentIdentity: (profileId: string) => ({
      profileId,
      role: null,
      aliases: new Set([profileId]),
    }),
    release: () => {},
  }),
}));
// mock-isolation: preferences come from the test table, not the shared state database.
vi.mock("../state/user-preferences.js", () => ({
  getUserPreferenceValues: async (profileIds: readonly string[], key: string) => ({
    values: new Map(
      profileIds.flatMap((id) => {
        const value = mocks.preferences.get(key)?.get(id);
        return value === undefined ? [] : [[id, value]];
      }),
    ),
    isCurrent: () => true,
  }),
}));
// mock-isolation: paired devices come from the test table, not the pairing store.
vi.mock("../infra/device-pairing-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/device-pairing-worker.js")>()),
  withCurrentDevicePairingSnapshot: (async (_stateDir, prepare) =>
    prepare(
      mocks.paired as never,
    )?.start()) satisfies typeof import("../infra/device-pairing-worker.js").withCurrentDevicePairingSnapshot,
}));
vi.mock("./openclaw-id/device-token-binding.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openclaw-id/device-token-binding.js")>()),
  prepareDeviceTokenBindingLookup: async () => () => undefined,
}));
vi.mock("./openclaw-id/tunnel-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openclaw-id/tunnel-principal.js")>()),
  prepareOpenClawIdTunnelPrincipalLookup: async () => () => undefined,
}));
vi.mock("./notification-authority.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./notification-authority.js")>()),
  withNotificationSessionFacts: async (
    _params: unknown,
    run: (facts: unknown) => Promise<unknown>,
  ) =>
    run({
      read: () => mocks.sessions,
      publication: (prepare?: () => Promise<void>) => prepare,
    }),
}));

const SESSION = "agent:research:taxes";
const SCOPES = ["operator.read", "operator.approvals", "operator.questions"];
const RELAY = "https://relay.example.test/relay";
const PROFILE = "profile-ana";
let stateDir: string;

function registration(deviceId: string, byte: number): NativePushRegistration {
  return {
    deviceId,
    userProfileId: PROFILE,
    platform: "ios",
    token: `token-${deviceId}`,
    key: Buffer.alloc(32, byte).toString("base64url"),
    ticket: `v1.ticket-${deviceId}`,
    relayUrl: RELAY,
    registeredAtMs: 1,
  };
}

function page(deviceId: string, report: Omit<AttentionPresenceReport, "atMs">): GatewayClient {
  return {
    connId: `conn-${deviceId}`,
    attentionPresence: { ...report, atMs: Date.now() },
    connect: { role: "operator", scopes: SCOPES, device: { id: deviceId } },
    authenticatedUserProfile: { profileId: PROFILE },
  } as unknown as GatewayClient;
}

function setPreference(prefKey: string, value: unknown) {
  mocks.preferences.set(prefKey, new Map([[PROFILE, value]]));
}

const finished = (): NotificationIntent => {
  const intent = resolveEventNotificationIntent(
    "chat",
    {
      state: "final",
      sessionKey: SESSION,
      runId: "run-7",
      message: { role: "assistant", content: "The return is filed." },
    },
    {
      agentId: "research",
      sessionKeys: [SESSION],
      notificationRun: { automation: false, replied: true },
    },
  );
  if (!intent) {
    throw new Error("expected an intent");
  }
  return { ...intent, canReceive: () => true };
};

async function deliverTo(clients: GatewayClient[]) {
  for (const [deviceId, byte] of [
    ["phone", 1],
    ["tablet", 2],
  ] as const) {
    await upsertNativePushRegistration(registration(deviceId, byte), stateDir);
    mocks.paired.push({
      deviceId,
      roles: ["operator"],
      approvedScopes: SCOPES,
      tokens: { operator: { role: "operator", scopes: SCOPES } },
    });
  }
  const sent: string[] = [];
  const destination = createNativeAttentionPushDestination({
    getRuntimeConfig: () =>
      ({ gateway: { push: { native: { relayUrl: RELAY } } } }) as OpenClawConfig,
    listClients: () => clients,
    baseDir: stateDir,
    fetchImpl: async (_url: string, init: RequestInit) => {
      sent.push((JSON.parse(init.body as string) as { token: string }).token);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  void destination.deliver(finished());
  await vi.waitFor(() =>
    expect(mocks.logs.filter((line) => line.message === "native push decision")).toHaveLength(2),
  );
  const decisions = Object.fromEntries(
    mocks.logs
      .filter((line) => line.message === "native push decision")
      .map(({ meta }) => [meta.device, meta.reason ?? meta.decision]),
  );
  return { sent: sent.toSorted((left, right) => left.localeCompare(right)), decisions };
}

beforeAll(async () => {
  await resolveAssistantIdentity({ cfg: {} as OpenClawConfig, agentId: "research" });
});

beforeEach(async () => {
  stateDir = await mkdtemp(path.join(os.tmpdir(), "native-push-in-use-"));
  mocks.logs.length = 0;
  mocks.preferences.clear();
  mocks.paired = [];
  mocks.sessions.clear();
  mocks.sessions.set(SESSION, {
    target: {
      agentId: "research",
      storePath: "/state/sessions.json",
      canonicalKey: SESSION,
      entry: { sessionId: "session-1", label: "Taxes 2026" },
    },
  });
  setPreference(WEB_PUSH_USER_PREFERENCES_KEY, {
    sessionScope: "all",
    detailLevel: "identified",
    categories: { approvalRequested: true, agentFinished: true, agentQuestion: true },
  });
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

describe("native push to only the device in use", () => {
  it("keeps sending to every phone by default while another device is in use", async () => {
    const { sent } = await deliverTo([page("desk", { visible: true, sessionKey: null })]);
    expect(sent).toEqual(["token-phone", "token-tablet"]);
  });

  it("skips every phone while the person uses their desk, saying why", async () => {
    setPreference(NOTIFICATION_DELIVERY_PREFERENCES_KEY, { sendTo: "device-in-use" });
    const { sent, decisions } = await deliverTo([
      page("desk", { visible: true, sessionKey: null }),
    ]);
    expect(sent).toEqual([]);
    expect(decisions).toEqual({ phone: "not-active-device", tablet: "not-active-device" });
  });

  it("sends to all of the phones when no device is clearly in use", async () => {
    setPreference(NOTIFICATION_DELIVERY_PREFERENCES_KEY, { sendTo: "device-in-use" });
    const { sent } = await deliverTo([page("desk", { visible: false, sessionKey: null })]);
    expect(sent).toEqual(["token-phone", "token-tablet"]);
  });

  it("sends nothing to the phone in use that shows the session, and nothing elsewhere", async () => {
    setPreference(NOTIFICATION_DELIVERY_PREFERENCES_KEY, { sendTo: "device-in-use" });
    const { sent, decisions } = await deliverTo([
      page("phone", { visible: true, sessionKey: SESSION, atLatest: true }),
    ]);
    expect(sent).toEqual([]);
    expect(decisions).toEqual({ phone: "viewing", tablet: "not-active-device" });
  });
});
