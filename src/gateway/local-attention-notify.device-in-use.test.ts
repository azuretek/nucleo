import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { NOTIFICATION_DELIVERY_PREFERENCES_KEY } from "../infra/notification-delivery-preferences.js";
import { WEB_PUSH_USER_PREFERENCES_KEY } from "../infra/push-web-preferences.js";
import { resolveAssistantIdentity } from "./assistant-identity.js";
import type { AttentionPresenceReport } from "./attention-presence.js";
import { withdrawViewedThread } from "./attention-withdraw.js";
import { createLocalAttentionDestination } from "./local-attention-notify.js";
import { resolveEventNotificationIntent, type NotificationIntent } from "./notification-intent.js";
import type { GatewayClient } from "./server-methods/client-types.js";

const memory = await vi.hoisted(async () =>
  (await import("./attention-withdraw-state.test-support.js")).createMemoryAttentionWithdrawState(),
);
// mock-isolation: delivery records and withdrawals live in memory, not the state database.
vi.mock("./attention-withdraw-state.js", () => memory.module);

const mocks = vi.hoisted(() => ({
  preferences: new Map<string, Map<string, unknown>>(),
  sessions: new Map<string, unknown>(),
  logs: [] as Array<{ message: string; meta: Record<string, unknown> }>,
}));

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const logger = actual.createSubsystemLogger(name);
      if (name !== "gateway/local-notifications") {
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
    readCurrentIdentity: (profileId: string) => ({ profileId }),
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
const PROFILE = "profile-ana";

function page(
  deviceId: string,
  report: Omit<AttentionPresenceReport, "atMs">,
  caps: string[] = [],
): GatewayClient {
  return {
    connId: `conn-${deviceId}`,
    attentionPresence: { ...report, atMs: Date.now() },
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      client: { id: "openclaw-control-ui", version: "test", platform: "web", mode: "webchat" },
      role: "operator",
      scopes: ["operator.read", "operator.approvals", "operator.questions"],
      caps,
      device: { id: deviceId, publicKey: "key", signature: "signature", signedAt: 0, nonce: "n" },
    },
    authenticatedUserProfile: { profileId: PROFILE },
  } as unknown as GatewayClient;
}

const deskWindow = (visible = false) =>
  page("desk", { visible, sessionKey: null }, ["notifications.local"]);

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
  const sent: string[] = [];
  const destination = createLocalAttentionDestination({
    getRuntimeConfig: () => ({}) as OpenClawConfig,
    listClients: () => clients,
    send: (connIds) => sent.push(...connIds),
  });
  void destination.deliver(finished());
  await vi.waitFor(() =>
    expect(
      mocks.logs.filter((line) => line.message === "local notification decision"),
    ).toHaveLength(clients.length),
  );
  const decisions = Object.fromEntries(
    mocks.logs
      .filter((line) => line.message === "local notification decision")
      .map(({ meta }) => [meta.device, meta.reason ?? meta.decision]),
  );
  return { sent: sent.toSorted((left, right) => left.localeCompare(right)), decisions };
}

beforeAll(async () => {
  await resolveAssistantIdentity({ cfg: {} as OpenClawConfig, agentId: "research" });
});

beforeEach(() => {
  mocks.logs.length = 0;
  mocks.preferences.clear();
  mocks.sessions.clear();
  memory.reset();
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

describe("desktop notices to only the device in use", () => {
  it("still notifies the desk window by default while the phone is in use", async () => {
    const { sent } = await deliverTo([
      deskWindow(),
      page("phone", { visible: true, sessionKey: "agent:research:other" }),
    ]);
    expect(sent).toEqual(["conn-desk", "conn-phone"]);
  });

  it("shows the banner on the phone in use and skips the desk window, saying why", async () => {
    setPreference(NOTIFICATION_DELIVERY_PREFERENCES_KEY, { sendTo: "device-in-use" });
    const { sent, decisions } = await deliverTo([
      deskWindow(),
      page("phone", { visible: true, sessionKey: "agent:research:other" }),
    ]);
    expect(sent).toEqual(["conn-phone"]);
    expect(decisions).toEqual({ desk: "not-active-device", phone: "sent" });
  });

  it("notifies the desk window when no device is clearly in use", async () => {
    setPreference(NOTIFICATION_DELIVERY_PREFERENCES_KEY, { sendTo: "device-in-use" });
    const { sent } = await deliverTo([
      deskWindow(),
      page("phone", { visible: false, sessionKey: null }),
    ]);
    expect(sent).toEqual(["conn-desk"]);
  });

  it("gives the phone that shows the session nothing, and the desk nothing either", async () => {
    setPreference(NOTIFICATION_DELIVERY_PREFERENCES_KEY, { sendTo: "device-in-use" });
    const { sent, decisions } = await deliverTo([
      deskWindow(),
      page("phone", { visible: true, sessionKey: SESSION, atLatest: true }),
    ]);
    expect(sent).toEqual([]);
    expect(decisions).toEqual({ desk: "not-active-device", phone: "viewing" });
  });

  it("withdraws a desktop notice from every open page once the session is viewed", async () => {
    setPreference(NOTIFICATION_DELIVERY_PREFERENCES_KEY, { clearWhenViewed: "every-device" });
    const desk = deskWindow();
    const phone = page("phone", { visible: false, sessionKey: null });
    await deliverTo([desk, phone]);
    await memory.settled();
    const broadcasts: string[][] = [];
    await withdrawViewedThread({
      viewer: phone,
      sessionKey: SESSION,
      listClients: () => [desk, phone],
      broadcast: (connIds) =>
        broadcasts.push([...connIds].toSorted((left, right) => left.localeCompare(right))),
      getRuntimeConfig: () => ({}),
    });
    expect(broadcasts).toEqual([["conn-desk", "conn-phone"]]);
  });
});
