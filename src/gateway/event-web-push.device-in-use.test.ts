import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { NOTIFICATION_DELIVERY_PREFERENCES_KEY } from "../infra/notification-delivery-preferences.js";
import type { BoundWebPushSubscription } from "../infra/push-web.js";
import type { GatewayClient } from "./server-methods/client-types.js";

const mocks = vi.hoisted(() => ({
  pairing: vi.fn(),
  profiles: vi.fn(),
  sessions: vi.fn(),
  subscriptions: vi.fn(),
  sender: vi.fn(),
  send: vi.fn(),
  preferences: vi.fn(),
  rolePolicy: vi.fn(),
  canReceive: vi.fn(),
  info: vi.fn(),
}));

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "gateway/web-push" ? { ...logger, info: mocks.info } : logger;
    },
  };
});

vi.mock("../infra/device-pairing-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/device-pairing-worker.js")>()),
  withCurrentDevicePairingSnapshot: (async (
    _stateDir,
    prepare,
    preparePublication,
    withPublication,
  ) => {
    const paired = mocks.pairing().paired;
    if (preparePublication) {
      await preparePublication();
    }
    const start = () => ({ value: prepare(paired)?.start() });
    return (withPublication ? await withPublication(start) : start()).value;
  }) satisfies typeof import("../infra/device-pairing-worker.js").withCurrentDevicePairingSnapshot,
}));

// mock-isolation: Control subscription snapshots and send settlement without network delivery.
vi.mock("../infra/push-web.js", () => ({
  getWebPushEventBindings: (async (mayNotify) => {
    const subscriptions: readonly BoundWebPushSubscription[] = mocks.subscriptions();
    if (!subscriptions.some(mayNotify)) {
      authorityCompleted.resolve();
      return undefined;
    }
    return {
      subscriptions,
      withCurrent: async (prepare, start) => {
        if (prepare) {
          await prepare();
        }
        try {
          return start([...subscriptions]);
        } finally {
          authorityCompleted.resolve();
        }
      },
    };
  }) satisfies typeof import("../infra/push-web.js").getWebPushEventBindings,
  prepareWebPushNotificationSender: mocks.sender,
}));

vi.mock("../state/user-profile-list.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/user-profile-list.js")>()),
  prepareUserProfileCatalog: mocks.profiles,
}));

vi.mock("./session-sharing-preparation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-sharing-preparation.js")>()),
  prepareSessionMutationFacts: mocks.sessions,
}));

vi.mock("../state/user-preferences.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/user-preferences.js")>()),
  getUserPreferenceValues: mocks.preferences,
}));

vi.mock("./operator-role-policy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./operator-role-policy.js")>()),
  resolveOperatorRolePolicyForAssignment: mocks.rolePolicy,
}));

vi.mock("./session-sharing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-sharing.js")>()),
  canReceiveSessionEvent: mocks.canReceive,
}));

const { createWebPushNotificationDestination } = await import("./event-web-push.js");
const { createNotificationDelivery } = await import("./notification-delivery.js");
const { captureNotificationRunFacts } = await import("./notification-run-facts.js");
const { resetAttentionWithdrawalsForTest, withdrawViewedThread } =
  await import("./attention-withdraw.js");
let authorityCompleted = createDeferred();

const PROFILE = "member-1";
const SESSION = "agent:research:thread.1";
const REPLY = { role: "assistant", content: [{ type: "text", text: "Done." }] };

function subscription(deviceId: string): BoundWebPushSubscription {
  return {
    subscriptionId: `subscription-${deviceId}`,
    endpoint: `https://push.example.test/${deviceId}`,
    keys: { p256dh: `p256dh-${deviceId}`, auth: `auth-${deviceId}` },
    createdAtMs: 1,
    updatedAtMs: 1,
    deviceId,
    userProfileId: PROFILE,
    devicePreferences: {
      enabled: true,
      label: "",
      detailLevel: "identified",
      sessionScope: "all",
      categories: { agentFinished: true },
    },
  };
}

function page(deviceId: string, presence: { visible: boolean; sessionKey?: string | null }) {
  return {
    connId: `conn-${deviceId}`,
    connect: { role: "operator", device: { id: deviceId } },
    attentionPresence: { atMs: Date.now(), ...presence },
    authenticatedUserProfile: { profileId: PROFILE },
  } as unknown as GatewayClient;
}

function deliveryPreference(value: Record<string, unknown> | undefined) {
  mocks.preferences.mockImplementation(async (profileIds: readonly string[], key: string) => ({
    values: new Map(
      key === NOTIFICATION_DELIVERY_PREFERENCES_KEY && value
        ? profileIds.map((id) => [id, value])
        : [],
    ),
    isCurrent: () => true,
  }));
}

async function finishWith(clients: GatewayClient[], runId = "run-1") {
  registerAgentRunContext(runId, {});
  onTestFinished(() => clearAgentRunContext(runId));
  createNotificationDelivery([
    createWebPushNotificationDestination(
      () => ({}),
      undefined,
      undefined,
      () => clients,
    ),
  ]).handleEvent(
    "chat",
    { state: "final", runId, message: REPLY },
    {
      agentId: "research",
      sessionKeys: [SESSION],
      notificationRun: captureNotificationRunFacts(runId),
    },
  );
  await authorityCompleted.promise;
  await vi.waitFor(() =>
    expect(
      mocks.info.mock.calls.filter(([message]) => message === "web push decision"),
    ).toHaveLength(2),
  );
  const sent = mocks.send.mock.calls.flatMap(([call]) =>
    call.subscriptions.map((entry: BoundWebPushSubscription) => entry.deviceId),
  );
  const reasons = mocks.info.mock.calls
    .filter(([message]) => message === "web push decision")
    .map(([, meta]) => (meta as { reason?: string; decision: string }).reason ?? "sent")
    .toSorted((left, right) => left.localeCompare(right));
  return { sent: sent.toSorted((left, right) => left.localeCompare(right)), reasons };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetAttentionWithdrawalsForTest();
  authorityCompleted = createDeferred();
  const subscriptions = [subscription("desk"), subscription("phone")];
  mocks.subscriptions.mockReturnValue(subscriptions);
  const scopes = ["operator.read"];
  mocks.pairing.mockReturnValue({
    paired: subscriptions.map(({ deviceId }) => ({
      deviceId,
      roles: ["operator"],
      approvedScopes: scopes,
      tokens: { operator: { role: "operator", scopes } },
    })),
  });
  mocks.sender.mockResolvedValue(mocks.send);
  mocks.send.mockImplementation(async ({ subscriptions: targets }) =>
    targets.map((entry: BoundWebPushSubscription) => ({
      ok: true,
      subscriptionId: entry.subscriptionId,
    })),
  );
  mocks.profiles.mockResolvedValue({
    readCurrentIdentity: (profileId: string) => ({
      profileId,
      role: null,
      aliases: new Set([profileId]),
    }),
    release: () => {},
  });
  mocks.sessions.mockResolvedValue({
    prepareRead: () => undefined,
    readCurrent: () => ({ target: null, membership: new Set<string>() }),
    release: () => {},
  });
  mocks.rolePolicy.mockReturnValue(undefined);
  mocks.canReceive.mockReturnValue(true);
  deliveryPreference(undefined);
});

describe("Web Push to only the device in use", () => {
  it("sends to every other browser by default while one is in use", async () => {
    await expect(finishWith([page("desk", { visible: true, sessionKey: null })])).resolves.toEqual({
      sent: ["phone"],
      reasons: ["present", "sent"],
    });
  });

  it("skips the other browsers while one is in use, saying why", async () => {
    deliveryPreference({ sendTo: "device-in-use" });
    await expect(finishWith([page("desk", { visible: true, sessionKey: null })])).resolves.toEqual({
      sent: [],
      reasons: ["not-active-device", "present"],
    });
  });

  it("sends to every browser when none is clearly in use", async () => {
    deliveryPreference({ sendTo: "device-in-use" });
    await expect(finishWith([page("desk", { visible: false, sessionKey: null })])).resolves.toEqual(
      { sent: ["desk", "phone"], reasons: ["sent", "sent"] },
    );
  });

  it("withdraws a delivered push once its session is viewed on another device", async () => {
    deliveryPreference({ clearWhenViewed: "every-device" });
    await finishWith([]);
    mocks.send.mockClear();
    const withdrawSend = vi.fn(async ({ subscriptions: targets }) =>
      targets.map((entry: BoundWebPushSubscription) => ({
        ok: true,
        subscriptionId: entry.subscriptionId,
      })),
    );
    const desk = page("desk", { visible: true, sessionKey: SESSION });
    await withdrawViewedThread({
      viewer: desk,
      sessionKey: SESSION,
      listClients: () => [desk],
      broadcast: () => {},
      prepareSender: async () => withdrawSend,
    });
    expect(withdrawSend).toHaveBeenCalledWith(
      expect.objectContaining({
        subscriptions: [expect.objectContaining({ deviceId: "phone" })],
        payload: { type: "withdraw", thread: SESSION, tags: ["openclaw-agent-finished-run-1"] },
      }),
    );
  });

  it("carries a withdrawal for Apple's push service on that browser's next notification", async () => {
    deliveryPreference({ clearWhenViewed: "every-device" });
    mocks.subscriptions.mockReturnValue([
      subscription("desk"),
      { ...subscription("phone"), endpoint: "https://web.push.apple.com/phone" },
    ]);
    await finishWith([]);
    const desk = page("desk", { visible: true, sessionKey: SESSION });
    const silent = vi.fn(async () => []);
    await expect(
      withdrawViewedThread({
        viewer: desk,
        sessionKey: SESSION,
        listClients: () => [desk],
        broadcast: () => {},
        prepareSender: async () => silent,
      }),
    ).resolves.toEqual({ pages: 1, pushed: 0, deferred: 1 });
    expect(silent).not.toHaveBeenCalled();

    mocks.send.mockClear();
    mocks.info.mockClear();
    authorityCompleted = createDeferred();
    await finishWith([], "run-2");
    const payloadFor = (deviceId: string) =>
      mocks.send.mock.calls.find(([call]) =>
        call.subscriptions.some((entry: BoundWebPushSubscription) => entry.deviceId === deviceId),
      )?.[0].payload;
    expect(payloadFor("phone")).toMatchObject({
      tag: "openclaw-agent-finished-run-2",
      withdraw: [{ thread: SESSION, tags: ["openclaw-agent-finished-run-1"] }],
    });
    expect(payloadFor("desk")).not.toHaveProperty("withdraw");
  });
});
