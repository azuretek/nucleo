import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  WEB_PUSH_USER_PREFERENCES_KEY,
  localNotificationDevicePreferencesKey,
} from "../infra/push-web-preferences.js";
import { resolveAssistantIdentity } from "./assistant-identity.js";
import type { ExecApprovalRecord } from "./exec-approval-manager.js";
import { createLocalAttentionDestination } from "./local-attention-notify.js";
import { createNotificationDelivery } from "./notification-delivery.js";
import { resolveEventNotificationIntent, type NotificationIntent } from "./notification-intent.js";
import type { GatewayClient } from "./server-methods/client-types.js";

const mocks = vi.hoisted(() => ({
  preferences: new Map<string, Map<string, unknown>>(),
  profiles: new Set<string>(),
  sessions: new Map<string, unknown>(),
  approvalVisible: vi.fn(() => true),
  logs: [] as Array<{ level: string; message: string; meta: unknown }>,
}));

// Captures this destination's own log lines; every other subsystem logs as usual.
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const logger = actual.createSubsystemLogger(name);
      if (name !== "gateway/local-notifications") {
        return logger;
      }
      return new Proxy(logger, {
        get(target, property, receiver) {
          if (property === "info" || property === "warn" || property === "error") {
            return (message: string, meta?: unknown) => {
              mocks.logs.push({ level: property, message, meta });
            };
          }
          return Reflect.get(target, property, receiver) as unknown;
        },
      });
    },
  };
});

// mock-isolation: profiles come from the test table, not the shared state database.
vi.mock("../state/user-profile-list.js", () => ({
  prepareUserProfileCatalog: async () => ({
    readCurrentIdentity: (profileId: string) =>
      mocks.profiles.has(profileId) ? { profileId } : undefined,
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
vi.mock("./server-methods/approval-record-lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./server-methods/approval-record-lookup.js")>()),
  isApprovalRecordVisibleToClient: mocks.approvalVisible,
}));

let cfg = {} as OpenClawConfig;
const SESSION = "agent:research:taxes";
const READ = "operator.read";
const APPROVALS = "operator.approvals";
const QUESTIONS = "operator.questions";

function client(params: {
  connId: string;
  deviceId: string;
  profileId?: string;
  scopes?: string[];
  caps?: string[];
}): GatewayClient {
  return {
    connId: params.connId,
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      client: { id: "openclaw-control-ui", version: "test", platform: "web", mode: "webchat" },
      role: "operator",
      scopes: params.scopes ?? [READ, APPROVALS, QUESTIONS],
      caps: params.caps ?? ["notifications.local"],
      device: {
        id: params.deviceId,
        publicKey: "key",
        signature: "signature",
        signedAt: 0,
        nonce: "nonce",
      },
    },
    ...(params.profileId
      ? {
          authenticatedUserProfile: {
            profileId: params.profileId,
            displayName: null,
            hasAvatar: false,
            updatedAt: 0,
          },
        }
      : {}),
  } as unknown as GatewayClient;
}

function setPreference(key: string, profileId: string, value: unknown) {
  const byProfile = mocks.preferences.get(key) ?? new Map<string, unknown>();
  byProfile.set(profileId, value);
  mocks.preferences.set(key, byProfile);
}

function accountDefaults(profileId: string, value: Record<string, unknown> = {}) {
  setPreference(WEB_PUSH_USER_PREFERENCES_KEY, profileId, {
    sessionScope: "all",
    detailLevel: "identified",
    ...value,
    categories: {
      approvalRequested: true,
      agentFinished: true,
      agentQuestion: true,
      ...(value.categories as Record<string, boolean> | undefined),
    },
  });
}

function session(entry: Record<string, unknown>) {
  mocks.sessions.set(SESSION, {
    target: {
      agentId: "research",
      storePath: "/state/sessions.json",
      canonicalKey: SESSION,
      entry: { sessionId: "session-1", ...entry },
    },
  });
}

function setup(clients: GatewayClient[]) {
  const send = vi.fn();
  const destination = createLocalAttentionDestination({
    getRuntimeConfig: () => cfg,
    listClients: () => clients,
    send: (connIds, payload) => send([...connIds].toSorted(), payload),
  });
  return { send, destination };
}

function visible(intent: NotificationIntent | null, canReceive = true): NotificationIntent {
  if (!intent) {
    throw new Error("expected an intent");
  }
  return { ...intent, canReceive: () => canReceive };
}

const finished = () =>
  visible(
    resolveEventNotificationIntent(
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
    ),
  );

const question = () =>
  visible(
    resolveEventNotificationIntent(
      "question.requested",
      { id: "q-1", sessionKey: SESSION, questions: [{ question: "Which year?" }] },
      { agentId: "research", sessionKeys: [SESSION] },
    ),
  );

const automationResult = () =>
  visible(
    resolveEventNotificationIntent(
      "cron",
      { action: "finished", status: "ok", jobId: "brief", runId: "run-9" },
      {
        agentId: "research",
        notificationAutomationResult: { title: "Morning brief", text: "Three meetings today." },
      },
    ),
  );

const FAILED_RUN = {
  action: "finished",
  status: "error",
  jobId: "watcher",
  runId: "run-3",
  job: { name: "Hourly watcher" },
};

/** The failed runs the shared fan-out hands on, the held one first and then a reported one. */
function failedRunIntents(): NotificationIntent[] {
  const intents: NotificationIntent[] = [];
  const fanOut = createNotificationDelivery([
    {
      deliver: (intent) => {
        intents.push(visible(intent));
      },
    },
  ]);
  fanOut.handleEvent("cron", FAILED_RUN, { notificationFailureHeld: true });
  fanOut.handleEvent("cron", FAILED_RUN);
  return intents;
}

function approvalRecord(): ExecApprovalRecord<unknown> {
  return {
    id: "appr-1",
    request: { command: "rm -rf build", agentId: "research", sessionKey: SESSION },
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 60_000,
  } as unknown as ExecApprovalRecord<unknown>;
}

/** Delivers and waits until the destination has finished, including its agent name read. */
async function deliver(
  destination: ReturnType<typeof setup>["destination"],
  intent: NotificationIntent,
) {
  void destination.deliver(intent);
  for (let turn = 0; turn < 20; turn += 1) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}

// The first agent identity read starts its worker pool; start it before any test times a delivery.
beforeAll(async () => {
  await resolveAssistantIdentity({ cfg: {} as OpenClawConfig, agentId: "research" });
});

beforeEach(() => {
  mocks.logs.length = 0;
  mocks.preferences.clear();
  mocks.profiles = new Set(["profile-ana"]);
  mocks.sessions.clear();
  mocks.approvalVisible.mockReturnValue(true);
  cfg = {} as OpenClawConfig;
  accountDefaults("profile-ana");
  session({ label: "Taxes 2026" });
});

describe("local attention notifications", () => {
  it("sends one readable alert with the reply's exact path to each declaring client", async () => {
    const { send, destination } = setup([
      client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" }),
      client({ connId: "plain", deviceId: "device-plain", profileId: "profile-ana", caps: [] }),
    ]);
    await deliver(destination, finished());
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(["desk"], {
      category: "agent-finished",
      title: "Taxes 2026 · research",
      body: "Reply ready",
      tag: "openclaw-agent-finished-run-7",
      path: "chat/research/taxes?run=run-7",
      sessionKey: SESSION,
      thread: SESSION,
      interruption: "active",
      // The Gateway time it was sent, so a withdrawal closes only older notices.
      at: expect.any(Number),
    });
  });

  it("titles an unnamed session by its generated title, and never by its key", async () => {
    session({ displayName: "Quarterly estimate" });
    const named = setup([
      client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" }),
    ]);
    await deliver(named.destination, question());
    expect(named.send.mock.calls[0]?.[1]).toMatchObject({
      title: "Quarterly estimate · research",
      body: "Answer needed",
      path: "ask/q-1",
    });

    session({});
    const bare = setup([
      client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" }),
    ]);
    await deliver(bare.destination, question());
    const title = bare.send.mock.calls[0]?.[1].title as string;
    expect(title).toBe("research");
    expect(title).not.toContain(SESSION);
  });

  it("folds a guest agent's display name into the title, and leaves the default agent out", async () => {
    cfg = {
      agents: { entries: { main: {}, research: { identity: { name: "Wren" } } } },
    } as OpenClawConfig;
    const guest = setup([
      client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" }),
    ]);
    await deliver(guest.destination, finished());
    expect(guest.send.mock.calls[0]?.[1]).toMatchObject({
      title: "Taxes 2026 · Wren",
      body: "Reply ready",
    });
    // The Notification API has no subtitle line.
    expect(guest.send.mock.calls[0]?.[1]).not.toHaveProperty("subtitle");

    cfg = { agents: { entries: { research: { identity: { name: "Wren" } } } } } as OpenClawConfig;
    const own = setup([
      client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" }),
    ]);
    await deliver(own.destination, finished());
    expect(own.send.mock.calls[0]?.[1].title).toBe("Taxes 2026");
  });

  it("puts the content alone in a Detailed body: the question, or what to approve", async () => {
    accountDefaults("profile-ana", { detailLevel: "detailed" });
    const { send, destination } = setup([
      client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" }),
    ]);
    await destination.handleApprovalRequested(approvalRecord());
    await deliver(destination, question());
    expect(send.mock.calls.map(([, payload]) => payload.body)).toEqual([
      "Approve: rm -rf build",
      "Which year?",
    ]);
  });

  it("shows the question itself at Detailed", async () => {
    accountDefaults("profile-ana", { detailLevel: "detailed" });
    const { send, destination } = setup([
      client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" }),
    ]);
    await deliver(destination, question());
    expect(send.mock.calls[0]?.[1].body).toBe("Which year?");
  });

  it("logs one decision per declaring connection, sent or why not, with no copy or session key", async () => {
    mocks.profiles.add("profile-ben");
    accountDefaults("profile-ben", { categories: { agentFinished: false } });
    const { destination } = setup([
      client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" }),
      client({ connId: "laptop", deviceId: "device-laptop", profileId: "profile-ben" }),
      client({ connId: "narrow", deviceId: "device-narrow", profileId: "profile-ana", scopes: [] }),
      client({ connId: "plain", deviceId: "device-plain", profileId: "profile-ana", caps: [] }),
    ]);
    await deliver(destination, finished());
    const decisions = mocks.logs
      .filter((line) => line.message === "local notification decision")
      .map((line) => Object.assign({ level: line.level }, line.meta as Record<string, unknown>));
    const line = { level: "info", category: "agent-finished" };
    expect(decisions.toSorted((a, b) => String(a.device).localeCompare(String(b.device)))).toEqual([
      { ...line, decision: "sent", device: "device-desk" },
      { ...line, decision: "skipped", reason: "category-off", device: "device-lapto" },
      { ...line, decision: "skipped", reason: "scope", device: "device-narro" },
    ]);
    const written = JSON.stringify(mocks.logs);
    for (const text of [SESSION, "Taxes 2026", "Reply ready"]) {
      expect(written).not.toContain(text);
    }
  });

  it("logs a delivery that could not complete as an error", async () => {
    const destination = createLocalAttentionDestination({
      getRuntimeConfig: () => cfg,
      listClients: () => {
        throw new Error("synthetic client registry failure");
      },
      send: vi.fn(),
    });
    void destination.deliver(finished());
    await vi.waitFor(() =>
      expect(mocks.logs).toContainEqual(
        expect.objectContaining({
          level: "error",
          message: "local notification delivery could not complete",
        }),
      ),
    );
  });

  it("sends an automation's result titled by the automation, opening its run", async () => {
    setPreference(localNotificationDevicePreferencesKey("device-laptop"), "profile-ana", {
      categories: { automationResult: false },
    });
    const { send, destination } = setup([
      client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" }),
      client({ connId: "laptop", deviceId: "device-laptop", profileId: "profile-ana" }),
    ]);
    await deliver(destination, automationResult());
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      ["desk"],
      expect.objectContaining({
        category: "automation-result",
        title: "Morning brief",
        body: "New result",
        tag: "openclaw-automation-result-brief",
        path: "automations?job=brief&run=run-9",
        thread: "automation-result",
      }),
    );
  });

  it("raises no failure notice for a failed run its automation's alert policy holds", async () => {
    accountDefaults("profile-ana", { categories: { scheduledTaskFailed: true } });
    const { send, destination } = setup([
      client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" }),
    ]);
    const intents = failedRunIntents();
    expect(intents).toHaveLength(1);
    await deliver(destination, intents[0]!);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      ["desk"],
      expect.objectContaining({
        category: "scheduled-task-failed",
        tag: "openclaw-cron-failed-watcher",
      }),
    );
  });

  it("stops an automation's result turned off in account defaults, or in quiet hours", async () => {
    const desk = client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" });
    accountDefaults("profile-ana", { categories: { automationResult: false } });
    const off = setup([desk]);
    await deliver(off.destination, automationResult());
    expect(off.send).not.toHaveBeenCalled();

    accountDefaults("profile-ana", {
      quietHours: { enabled: true, startMinute: 0, endMinute: 1439, timeZone: "UTC" },
    });
    const quiet = setup([desk]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 0, 1, 12) });
    try {
      await deliver(quiet.destination, automationResult());
    } finally {
      vi.useRealTimers();
    }
    expect(quiet.send).not.toHaveBeenCalled();
  });

  it("stops a category turned off in account defaults", async () => {
    accountDefaults("profile-ana", { categories: { agentFinished: false } });
    const { send, destination } = setup([
      client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" }),
    ]);
    await deliver(destination, finished());
    expect(send).not.toHaveBeenCalled();
  });

  it("stays silent during quiet hours", async () => {
    accountDefaults("profile-ana", {
      quietHours: { enabled: true, startMinute: 0, endMinute: 1439, timeZone: "UTC" },
    });
    const { send, destination } = setup([
      client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" }),
    ]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 0, 1, 12) });
    try {
      await deliver(destination, finished());
    } finally {
      vi.useRealTimers();
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps two clients of one profile apart: a device override mutes only that device", async () => {
    setPreference(localNotificationDevicePreferencesKey("device-laptop"), "profile-ana", {
      categories: { agentFinished: false },
    });
    setPreference(localNotificationDevicePreferencesKey("device-desk"), "profile-ana", {
      label: "Desk",
    });
    const { send, destination } = setup([
      client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" }),
      client({ connId: "laptop", deviceId: "device-laptop", profileId: "profile-ana" }),
    ]);
    await deliver(destination, finished());
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      ["desk"],
      expect.objectContaining({ title: "Desk · Taxes 2026 · research" }),
    );
  });

  it("never notifies a session the client cannot see", async () => {
    const { send, destination } = setup([
      client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" }),
    ]);
    await deliver(destination, visible(finished(), false));
    expect(send).not.toHaveBeenCalled();
  });

  it("honours a session scope of sessions involving me", async () => {
    accountDefaults("profile-ana", { sessionScope: "involving-me" });
    const { send, destination } = setup([
      client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" }),
    ]);
    await deliver(destination, finished());
    expect(send).not.toHaveBeenCalled();
  });

  it("sends approval alerts only to clients holding operator.approvals, opening that approval", async () => {
    const { send, destination } = setup([
      client({ connId: "reviewer", deviceId: "device-a", profileId: "profile-ana" }),
      client({ connId: "reader", deviceId: "device-b", profileId: "profile-ana", scopes: [READ] }),
    ]);
    await expect(destination.handleApprovalRequested(approvalRecord())).resolves.toBe(1);
    expect(send).toHaveBeenCalledWith(["reviewer"], {
      category: "approval-requested",
      title: "Taxes 2026 · research",
      body: "Approval needed",
      tag: "openclaw-approval-appr-1",
      path: "approve/appr-1",
      sessionKey: SESSION,
      thread: SESSION,
      interruption: "time-sensitive",
      at: expect.any(Number),
    });
  });

  it("sends nothing for an approval that is already resolved", async () => {
    const { send, destination } = setup([
      client({ connId: "reviewer", deviceId: "device-a", profileId: "profile-ana" }),
    ]);
    const record = { ...approvalRecord(), resolvedAtMs: Date.now() };
    await expect(destination.handleApprovalRequested(record)).resolves.toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("drops a client whose connection closed while settings loaded", async () => {
    const desk = client({ connId: "desk", deviceId: "device-desk", profileId: "profile-ana" });
    const clients = [desk];
    const { send, destination } = setup(clients);
    mocks.approvalVisible.mockImplementation(() => {
      (desk as { invalidated?: boolean }).invalidated = true;
      return true;
    });
    await expect(destination.handleApprovalRequested(approvalRecord())).resolves.toBe(0);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("local attention notifications, per session", () => {
  const reporting = (
    params: Parameters<typeof client>[0],
    report: { visible: boolean; sessionKey: string | null; atLatest?: boolean },
  ) =>
    ({
      ...client(params),
      attentionPresence: { ...report, atMs: Date.now() },
    }) as unknown as GatewayClient;
  const decisions = () =>
    mocks.logs
      .filter(({ message }) => message === "local notification decision")
      .map(({ meta }) => meta);

  it("sends nothing to a page showing the alert's session, at its latest message or scrolled up", async () => {
    for (const atLatest of [true, false]) {
      mocks.logs.length = 0;
      const { send, destination } = setup([
        reporting(
          { connId: "desk", deviceId: "device-desk", profileId: "profile-ana" },
          { visible: true, sessionKey: SESSION, atLatest },
        ),
      ]);
      await deliver(destination, finished());
      expect(send).not.toHaveBeenCalled();
      expect(decisions()).toEqual([
        expect.objectContaining({ decision: "skipped", reason: "viewing" }),
      ]);
    }
  });

  it("hands a phone's page in front on another session the alert for its in-app banner", async () => {
    const { send, destination } = setup([
      reporting(
        { connId: "phone", deviceId: "device-phone", profileId: "profile-ana", caps: [] },
        { visible: true, sessionKey: "agent:research:other", atLatest: true },
      ),
    ]);
    await deliver(destination, question());
    expect(send).toHaveBeenCalledWith(
      ["phone"],
      expect.objectContaining({ path: "ask/q-1", thread: SESSION, interruption: "time-sensitive" }),
    );
  });

  it("skips a banner-only page that is not in front, which its device's push covers", async () => {
    const { send, destination } = setup([
      reporting(
        { connId: "phone", deviceId: "device-phone", profileId: "profile-ana", caps: [] },
        { visible: false, sessionKey: SESSION },
      ),
    ]);
    await deliver(destination, finished());
    expect(send).not.toHaveBeenCalled();
    expect(decisions()).toEqual([expect.objectContaining({ decision: "skipped", reason: "away" })]);
  });

  it("still notifies a desktop window that is not in front, even on that very session", async () => {
    const { send, destination } = setup([
      reporting(
        { connId: "desk", deviceId: "device-desk", profileId: "profile-ana" },
        { visible: false, sessionKey: SESSION, atLatest: true },
      ),
    ]);
    await deliver(destination, finished());
    expect(send).toHaveBeenCalledTimes(1);
  });
});
