import { createDecipheriv } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  onInternalDiagnosticEvent,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import {
  listNativePushRegistrations,
  upsertNativePushRegistration,
  type NativePushRegistration,
} from "../infra/push-native.js";
import {
  WEB_PUSH_USER_PREFERENCES_KEY,
  localNotificationDevicePreferencesKey,
} from "../infra/push-web-preferences.js";
import { flushLogger, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { ATTENTION_RULE_CASES } from "../shared/attention-rules.test-fixtures.js";
import { resolveAssistantIdentity } from "./assistant-identity.js";
import { ATTENTION_PRESENCE_FRESH_MS, type AttentionPresenceReport } from "./attention-presence.js";
import { withdrawViewedThread } from "./attention-withdraw.js";
import type { ExecApprovalRecord } from "./exec-approval-manager.js";
import { createNativeAttentionPushDestination } from "./native-attention-push.js";
import { createNotificationDelivery } from "./notification-delivery.js";
import { resolveEventNotificationIntent, type NotificationIntent } from "./notification-intent.js";
import type { GatewayClient } from "./server-methods/client-types.js";

const memory = await vi.hoisted(async () =>
  (await import("./attention-withdraw-state.test-support.js")).createMemoryAttentionWithdrawState(),
);
// mock-isolation: delivery records and withdrawals live in memory, not the state database.
vi.mock("./attention-withdraw-state.js", () => memory.module);

const mocks = vi.hoisted(() => ({
  preferences: new Map<string, Map<string, unknown>>(),
  profiles: new Set<string>(),
  sessions: new Map<string, unknown>(),
  paired: [] as unknown[],
  approvalVisible: vi.fn(() => true),
  logs: [] as Array<{ level: string; message: string; meta: unknown }>,
  /** Also hand the captured lines to the real logger, for the level test. */
  forwardLogs: false,
}));

// Captures this destination's own log lines; every other subsystem logs as usual.
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const logger = actual.createSubsystemLogger(name);
      if (name !== "gateway/native-push") {
        return logger;
      }
      return new Proxy(logger, {
        get(target, property, receiver) {
          if (property === "info" || property === "warn" || property === "error") {
            const write = Reflect.get(target, property, receiver) as (
              message: string,
              meta?: unknown,
            ) => void;
            return (message: string, meta?: unknown) => {
              mocks.logs.push({ level: property, message, meta });
              if (mocks.forwardLogs) {
                write.call(target, message, meta);
              }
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
      mocks.profiles.has(profileId)
        ? { profileId, role: null, aliases: new Set([profileId]) }
        : undefined,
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
// mock-isolation: no OpenClaw ID tunnel bindings in these tests.
vi.mock("./openclaw-id/device-token-binding.js", () => ({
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
vi.mock("./server-methods/approval-record-lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./server-methods/approval-record-lookup.js")>()),
  isApprovalRecordVisibleToClient: mocks.approvalVisible,
}));

const SESSION = "agent:research:taxes";
const READ = "operator.read";
const APPROVALS = "operator.approvals";
const QUESTIONS = "operator.questions";
const RELAY = "https://relay.example.test/relay";

let stateDir: string;

function deviceKey(byte: number): string {
  return Buffer.alloc(32, byte).toString("base64url");
}

/** What the phone does: open the sealed notice with its key (CryptoKit's combined form). */
function open(sealed: string, keyText: string): Record<string, unknown> {
  const bytes = Buffer.from(sealed, "base64url");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(keyText, "base64url"),
    bytes.subarray(0, 12),
  );
  decipher.setAuthTag(bytes.subarray(-16));
  const plain = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
  return JSON.parse(plain.toString("utf8")) as Record<string, unknown>;
}

function registration(deviceId: string, byte: number, profileId = "profile-ana") {
  return {
    deviceId,
    userProfileId: profileId,
    platform: "ios",
    token: `token-${deviceId}`,
    key: deviceKey(byte),
    ticket: `v1.ticket-${deviceId}`,
    relayUrl: RELAY,
    registeredAtMs: 1,
  } satisfies NativePushRegistration;
}

function pair(deviceId: string, scopes = [READ, APPROVALS, QUESTIONS], revoked = false) {
  mocks.paired.push({
    deviceId,
    roles: ["operator"],
    approvedScopes: scopes,
    tokens: {
      operator: { role: "operator", scopes, ...(revoked ? { revokedAtMs: 5 } : {}) },
    },
  });
}

/**
 * An open connection of a paired device. `attentionPresence` is its page's last visibility
 * report; a connection without one is an older client, judged by `lastInboundFrameAt`.
 */
function openClient(
  deviceId: string,
  state: { attentionPresence?: AttentionPresenceReport; lastInboundFrameAt?: number } = {},
  connId = `conn-${deviceId}`,
): GatewayClient {
  return {
    ...state,
    connId,
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      client: { id: "openclaw-control-ui", version: "test", platform: "ios", mode: "webchat" },
      role: "operator",
      scopes: [READ],
      device: { id: deviceId, publicKey: "k", signature: "s", signedAt: 0, nonce: "n" },
    },
  } as unknown as GatewayClient;
}

function setPreference(prefKey: string, profileId: string, value: unknown) {
  const byProfile = mocks.preferences.get(prefKey) ?? new Map<string, unknown>();
  byProfile.set(profileId, value);
  mocks.preferences.set(prefKey, byProfile);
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

type RelayCall = { url: string; body: Record<string, unknown> };

function setup(options: { clients?: GatewayClient[]; status?: number; cfg?: OpenClawConfig } = {}) {
  const calls: RelayCall[] = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(init.body as string) as Record<string, unknown> });
    return new Response(JSON.stringify({ ok: true }), { status: options.status ?? 200 });
  });
  const destination = createNativeAttentionPushDestination({
    getRuntimeConfig: () =>
      options.cfg ?? ({ gateway: { push: { native: { relayUrl: RELAY } } } } as OpenClawConfig),
    listClients: () => options.clients ?? [],
    baseDir: stateDir,
    fetchImpl,
  });
  return { calls, destination };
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

/** Delivers and waits until the destination has finished its relay calls and cleanup. */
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

beforeEach(async () => {
  stateDir = await mkdtemp(path.join(os.tmpdir(), "native-push-"));
  mocks.logs.length = 0;
  mocks.preferences.clear();
  mocks.profiles = new Set(["profile-ana"]);
  mocks.sessions.clear();
  mocks.paired = [];
  mocks.approvalVisible.mockReturnValue(true);
  accountDefaults("profile-ana");
  session({ label: "Taxes 2026" });
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

describe("native attention push", () => {
  it("seals one readable alert with the reply's exact path for each offline device", async () => {
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    pair("phone");
    const { calls, destination } = setup();
    await deliver(destination, finished());
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${RELAY}/send`);
    expect(Object.keys(calls[0]?.body ?? {}).toSorted()).toEqual(["sealed", "ticket", "token"]);
    expect(calls[0]?.body).toMatchObject({ token: "token-phone", ticket: "v1.ticket-phone" });
    expect(open(String(calls[0]?.body.sealed), deviceKey(1))).toEqual({
      v: 1,
      category: "agent-finished",
      title: "Taxes 2026",
      subtitle: "research",
      body: "Reply ready",
      tag: "openclaw-agent-finished-run-7",
      path: "chat/research/taxes?run=run-7",
      sessionKey: SESSION,
      thread: SESSION,
      interruption: "active",
      at: expect.any(Number),
    });
  });

  describe("whether someone is looking at the phone", () => {
    const sent = async (clients: GatewayClient[]) => {
      await upsertNativePushRegistration(registration("phone", 1), stateDir);
      pair("phone");
      const { calls, destination } = setup({ clients });
      await deliver(destination, finished());
      return calls.length;
    };
    const ago = (ms: number) => Date.now() - ms;
    const STALE = ATTENTION_PRESENCE_FRESH_MS + 1_000;

    it("alerts a locked phone whose suspended app still holds its connection open", async () => {
      // iOS suspends the web view without closing its socket: it stays open and silent.
      await expect(
        sent([openClient("phone", { lastInboundFrameAt: ago(5 * 60_000) })]),
      ).resolves.toBe(1);
    });

    it("alerts a phone whose open connection reported its page hidden", async () => {
      await expect(
        sent([openClient("phone", { attentionPresence: { visible: false, atMs: ago(0) } })]),
      ).resolves.toBe(1);
    });

    it("sends nothing while a connection of the phone reports its page visible", async () => {
      await expect(
        sent([
          // An earlier connection the suspended app never closed does not decide it either way.
          openClient("phone", { attentionPresence: { visible: false, atMs: ago(STALE) } }, "old"),
          openClient("phone", { attentionPresence: { visible: true, atMs: ago(1_000) } }, "new"),
        ]),
      ).resolves.toBe(0);
    });

    it("alerts once a visible report has gone stale, because a suspended page cannot repeat it", async () => {
      await expect(
        sent([openClient("phone", { attentionPresence: { visible: true, atMs: ago(STALE) } })]),
      ).resolves.toBe(1);
    });

    it("lets a hidden report win over the connection's later frames", async () => {
      await expect(
        sent([
          openClient("phone", {
            attentionPresence: { visible: false, atMs: ago(STALE) },
            lastInboundFrameAt: ago(0),
          }),
        ]),
      ).resolves.toBe(1);
    });

    it("counts an older client that never reports only for a short grace after its last frame", async () => {
      await expect(sent([openClient("phone", { lastInboundFrameAt: ago(1_000) })])).resolves.toBe(
        0,
      );
      mocks.paired = [];
      await expect(sent([openClient("phone", { lastInboundFrameAt: ago(STALE) })])).resolves.toBe(
        1,
      );
    });

    it("ignores a present connection of another device", async () => {
      await expect(
        sent([openClient("desk", { attentionPresence: { visible: true, atMs: ago(0) } })]),
      ).resolves.toBe(1);
    });
  });

  it("emits one diagnostic decision per device for traces and metrics, with no id or secret", async () => {
    type Decision = Extract<DiagnosticEventPayload, { type: "notification.push.decision" }>;
    const events: Decision[] = [];
    const stop = onInternalDiagnosticEvent((event) => {
      if (event.type === "notification.push.decision") {
        events.push(event);
      }
    });
    try {
      await upsertNativePushRegistration(registration("phone", 1), stateDir);
      await upsertNativePushRegistration(registration("tablet", 2), stateDir);
      pair("phone");
      pair("tablet");
      const { destination } = setup({
        clients: [openClient("tablet", { attentionPresence: { visible: true, atMs: Date.now() } })],
      });
      await deliver(destination, finished());
      await vi.waitFor(() => expect(events).toHaveLength(2));
      const sent = events.find((event) => event.outcome === "sent");
      const skipped = events.find((event) => event.outcome === "skipped");
      expect(sent).toMatchObject({
        transport: "native",
        category: "agent-finished",
        durationMs: expect.any(Number),
        sendDurationMs: expect.any(Number),
      });
      expect(sent).not.toHaveProperty("reason");
      expect(skipped).toMatchObject({
        transport: "native",
        category: "agent-finished",
        reason: "present",
        durationMs: expect.any(Number),
      });
      expect(skipped).not.toHaveProperty("sendDurationMs");
      const written = JSON.stringify(events);
      for (const text of [
        "phone",
        "tablet",
        "token-",
        "v1.ticket",
        deviceKey(1),
        SESSION,
        "Taxes",
      ]) {
        expect(written).not.toContain(text);
      }
    } finally {
      stop();
    }
  });

  it("writes the decision line only when info is on, and a lost alert as an error at warn", async () => {
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    pair("phone");
    const dir = await mkdtemp(path.join(os.tmpdir(), "native-push-log-"));
    const written = async (level: "info" | "warn", status: number) => {
      const file = path.join(dir, `${level}-${status}.log`);
      setLoggerOverride({ level, consoleLevel: "silent", file });
      await deliver(setup({ status }).destination, finished());
      await flushLogger();
      const text = await readFile(file, "utf8").catch(() => "");
      return text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { message?: unknown; _meta?: { logLevelName?: string } })
        .filter((record) => String(record.message).includes("native push decision"))
        .map((record) => record._meta?.logLevelName);
    };
    mocks.forwardLogs = true;
    try {
      // The default stream carries warn and above: a sent alert writes nothing there.
      await expect(written("warn", 200)).resolves.toEqual([]);
      await expect(written("warn", 500)).resolves.toEqual(["ERROR"]);
      await expect(written("info", 200)).resolves.toEqual(["INFO"]);
    } finally {
      mocks.forwardLogs = false;
      setLoggerOverride(null);
      resetLogger();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("logs one decision per device, sent or why not, with no token, key, copy or session key", async () => {
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    pair("phone");
    const decisions = () =>
      mocks.logs
        .filter((line) => line.message === "native push decision")
        .map((line) => Object.assign({ level: line.level }, line.meta as Record<string, unknown>));
    const run = async (
      options: Parameters<typeof setup>[0] = {},
      intent: NotificationIntent = finished(),
    ) => {
      mocks.logs.length = 0;
      await deliver(setup(options).destination, intent);
      return decisions();
    };
    const line = { category: "agent-finished", platform: "ios", device: "phone" };

    await expect(run()).resolves.toEqual([
      { level: "info", decision: "sent", sendDurationMs: expect.any(Number), ...line },
    ]);
    await expect(
      run({
        clients: [openClient("phone", { attentionPresence: { visible: true, atMs: Date.now() } })],
      }),
    ).resolves.toEqual([{ level: "info", decision: "skipped", reason: "present", ...line }]);
    await expect(
      run({ cfg: { gateway: { push: { native: { relayUrl: null } } } } as OpenClawConfig }),
    ).resolves.toEqual([{ level: "warn", decision: "skipped", reason: "relay-off", ...line }]);
    await expect(run({ status: 500 })).resolves.toEqual([
      {
        level: "error",
        decision: "failed",
        reason: "relay-error",
        status: 500,
        sendDurationMs: expect.any(Number),
        ...line,
      },
    ]);

    accountDefaults("profile-ana", {
      quietHours: { enabled: true, startMinute: 0, endMinute: 1439, timeZone: "UTC" },
    });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 0, 1, 12) });
    try {
      await expect(run()).resolves.toEqual([
        { level: "info", decision: "skipped", reason: "quiet-hours", ...line },
      ]);
    } finally {
      vi.useRealTimers();
    }
    accountDefaults("profile-ana", { categories: { agentFinished: false } });
    await expect(run()).resolves.toEqual([
      { level: "info", decision: "skipped", reason: "category-off", ...line },
    ]);

    // A device without the approval scope is not a current target for an approval.
    accountDefaults("profile-ana");
    mocks.paired = [];
    pair("phone", [READ]);
    mocks.logs.length = 0;
    await setup().destination.handleApprovalRequested(approvalRecord());
    expect(decisions()).toEqual([
      {
        level: "info",
        decision: "skipped",
        reason: "scope",
        category: "approval-requested",
        platform: "ios",
        device: "phone",
      },
    ]);

    // A token the relay reports gone removes the registration: important, but no action needed.
    mocks.paired = [];
    pair("phone");
    await expect(run({ status: 410 })).resolves.toEqual([
      {
        level: "warn",
        decision: "failed",
        reason: "relay-gone",
        sendDurationMs: expect.any(Number),
        ...line,
      },
    ]);
    await vi.waitFor(() =>
      expect(mocks.logs).toContainEqual({
        level: "warn",
        message: "native push registration removed",
        meta: { reason: "relay-gone", platform: "ios" },
      }),
    );

    const written = JSON.stringify(mocks.logs);
    for (const secret of ["token-phone", "v1.ticket-phone", deviceKey(1), SESSION, "Taxes 2026"]) {
      expect(written).not.toContain(secret);
    }
  });

  it("logs a delivery that could not complete as an error, since its alert is lost", async () => {
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    pair("phone");
    const destination = createNativeAttentionPushDestination({
      getRuntimeConfig: () => {
        throw new Error("synthetic configuration read failure");
      },
      listClients: () => [],
      baseDir: stateDir,
      fetchImpl: vi.fn(),
    });
    await deliver(destination, finished());
    expect(mocks.logs).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: "native push delivery could not complete",
        meta: expect.objectContaining({ category: "agent-finished", retry: false }),
      }),
    );
  });

  it("opens a question at its own page and titles an unnamed session by its generated title", async () => {
    session({ displayName: "Quarterly estimate" });
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    pair("phone");
    const { calls, destination } = setup();
    await deliver(destination, question());
    expect(open(String(calls[0]?.body.sealed), deviceKey(1))).toMatchObject({
      title: "Quarterly estimate",
      subtitle: "research",
      body: "Answer needed",
      path: "ask/q-1",
    });
  });

  it("seals an automation's result for each phone that keeps the category on", async () => {
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    await upsertNativePushRegistration(registration("tablet", 2), stateDir);
    pair("phone");
    pair("tablet");
    setPreference(localNotificationDevicePreferencesKey("tablet"), "profile-ana", {
      categories: { automationResult: false },
    });
    setPreference(localNotificationDevicePreferencesKey("phone"), "profile-ana", {
      detailLevel: "detailed",
    });
    const { calls, destination } = setup();
    await deliver(destination, automationResult());
    expect(calls.map(({ body }) => body.token)).toEqual(["token-phone"]);
    expect(open(String(calls[0]?.body.sealed), deviceKey(1))).toMatchObject({
      category: "automation-result",
      title: "Morning brief",
      body: "Three meetings today.",
      tag: "openclaw-automation-result-brief",
      path: "automations?job=brief&run=run-9",
      thread: "automation-result",
    });
  });

  it("seals no failure notice for a failed run its automation's alert policy holds", async () => {
    accountDefaults("profile-ana", { categories: { scheduledTaskFailed: true } });
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    pair("phone");
    const { calls, destination } = setup();
    const intents = failedRunIntents();
    expect(intents).toHaveLength(1);
    await deliver(destination, intents[0]!);
    expect(calls).toHaveLength(1);
    expect(open(String(calls[0]?.body.sealed), deviceKey(1))).toMatchObject({
      category: "scheduled-task-failed",
      tag: "openclaw-cron-failed-watcher",
    });
  });

  it("stops an automation's result turned off in account defaults", async () => {
    accountDefaults("profile-ana", { categories: { automationResult: false } });
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    pair("phone");
    const { calls, destination } = setup();
    await deliver(destination, automationResult());
    expect(calls).toHaveLength(0);
  });

  it("stops a category turned off in account defaults", async () => {
    accountDefaults("profile-ana", { categories: { agentFinished: false } });
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    pair("phone");
    const { calls, destination } = setup();
    await deliver(destination, finished());
    expect(calls).toHaveLength(0);
  });

  it("stays silent during quiet hours", async () => {
    accountDefaults("profile-ana", {
      quietHours: { enabled: true, startMinute: 0, endMinute: 1439, timeZone: "UTC" },
    });
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    pair("phone");
    const { calls, destination } = setup();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 0, 1, 12) });
    try {
      await deliver(destination, finished());
    } finally {
      vi.useRealTimers();
    }
    expect(calls).toHaveLength(0);
  });

  it("keeps two phones of one profile apart: an override mutes or words only its device", async () => {
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    await upsertNativePushRegistration(registration("tablet", 2), stateDir);
    pair("phone");
    pair("tablet");
    setPreference(localNotificationDevicePreferencesKey("tablet"), "profile-ana", {
      categories: { agentFinished: false },
    });
    setPreference(localNotificationDevicePreferencesKey("phone"), "profile-ana", {
      label: "Phone",
    });
    const { calls, destination } = setup();
    await deliver(destination, finished());
    expect(calls.map(({ body }) => body.token)).toEqual(["token-phone"]);
    expect(open(String(calls[0]?.body.sealed), deviceKey(1)).title).toBe("Phone · Taxes 2026");
  });

  it("never notifies a session the device cannot see", async () => {
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    pair("phone");
    const { calls, destination } = setup();
    await deliver(destination, visible(finished(), false));
    expect(calls).toHaveLength(0);
  });

  it("honours a session scope of sessions involving me", async () => {
    accountDefaults("profile-ana", { sessionScope: "involving-me" });
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    pair("phone");
    const { calls, destination } = setup();
    await deliver(destination, finished());
    expect(calls).toHaveLength(0);
  });

  it("sends approval alerts only to devices holding operator.approvals, opening that approval", async () => {
    await upsertNativePushRegistration(registration("reviewer", 1), stateDir);
    await upsertNativePushRegistration(registration("reader", 2), stateDir);
    pair("reviewer");
    pair("reader", [READ]);
    const { calls, destination } = setup();
    await expect(destination.handleApprovalRequested(approvalRecord())).resolves.toBe(1);
    expect(calls.map(({ body }) => body.token)).toEqual(["token-reviewer"]);
    expect(open(String(calls[0]?.body.sealed), deviceKey(1))).toEqual({
      v: 1,
      category: "approval-requested",
      title: "Taxes 2026",
      subtitle: "research",
      body: "Approval needed",
      tag: "openclaw-approval-appr-1",
      path: "approve/appr-1",
      sessionKey: SESSION,
      thread: SESSION,
      interruption: "time-sensitive",
      at: expect.any(Number),
    });
  });

  it("names a guest agent by its display name on the subtitle, and sends none for the default agent", async () => {
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    pair("phone");
    const relay = { gateway: { push: { native: { relayUrl: RELAY } } } };
    const guest = setup({
      cfg: {
        ...relay,
        agents: { entries: { main: {}, research: { identity: { name: "Wren" } } } },
      } as OpenClawConfig,
    });
    await deliver(guest.destination, finished());
    expect(open(String(guest.calls[0]?.body.sealed), deviceKey(1))).toMatchObject({
      title: "Taxes 2026",
      subtitle: "Wren",
      body: "Reply ready",
    });

    const own = setup({
      cfg: {
        ...relay,
        agents: { entries: { research: { identity: { name: "Wren" } } } },
      } as OpenClawConfig,
    });
    await deliver(own.destination, finished());
    const notice = open(String(own.calls[0]?.body.sealed), deviceKey(1));
    expect(notice.title).toBe("Taxes 2026");
    expect(notice).not.toHaveProperty("subtitle");
  });

  it("puts the content alone in a Detailed body: the question, or what to approve", async () => {
    accountDefaults("profile-ana", { detailLevel: "detailed" });
    await upsertNativePushRegistration(registration("reviewer", 1), stateDir);
    pair("reviewer");
    const { calls, destination } = setup();
    await destination.handleApprovalRequested(approvalRecord());
    await deliver(destination, question());
    expect(calls.map(({ body }) => open(String(body.sealed), deviceKey(1)).body)).toEqual([
      "Approve: rm -rf build",
      "Which year?",
    ]);
  });

  it("sends nothing for an approval that is already resolved", async () => {
    await upsertNativePushRegistration(registration("reviewer", 1), stateDir);
    pair("reviewer");
    const { calls, destination } = setup();
    const record = { ...approvalRecord(), resolvedAtMs: Date.now() };
    await expect(destination.handleApprovalRequested(record)).resolves.toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("forgets a device the relay reports gone", async () => {
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    pair("phone");
    const { calls, destination } = setup({ status: 410 });
    await deliver(destination, finished());
    expect(calls).toHaveLength(1);
    await vi.waitFor(async () => expect(await listNativePushRegistrations(stateDir)).toEqual([]));
  });

  it("stops a revoked device and forgets its registration, leaving the other phone", async () => {
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    await upsertNativePushRegistration(registration("old-phone", 2), stateDir);
    pair("phone");
    pair("old-phone", [READ, APPROVALS, QUESTIONS], true);
    const { calls, destination } = setup();
    await deliver(destination, finished());
    expect(calls.map(({ body }) => body.token)).toEqual(["token-phone"]);
    await vi.waitFor(async () =>
      expect((await listNativePushRegistrations(stateDir)).map((r) => r.deviceId)).toEqual([
        "phone",
      ]),
    );
  });

  it("sends nothing when the relay is switched off", async () => {
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    pair("phone");
    const { calls, destination } = setup({
      cfg: { gateway: { push: { native: { relayUrl: null } } } } as OpenClawConfig,
    });
    await deliver(destination, finished());
    expect(calls).toHaveLength(0);
  });
});

describe("native attention push, per session", () => {
  beforeEach(() => memory.reset());

  // The shared cases, with the alert about this file's session: a page that shows the case's own
  // session shows SESSION, and one that shows another shows a different session.
  for (const rule of ATTENTION_RULE_CASES.filter((testCase) => testCase.sessionKey)) {
    it(`rule ${rule.rule}: ${rule.name}`, async () => {
      await upsertNativePushRegistration(registration("phone", 1), stateDir);
      pair("phone");
      const shown = (key: string | null | undefined) =>
        key === undefined || key === null
          ? key
          : key === rule.sessionKey
            ? SESSION
            : "agent:research:other";
      const clients = rule.view
        ? [
            openClient("phone", {
              attentionPresence: {
                visible: rule.view.inFront,
                atMs: Date.now(),
                ...(rule.view.sessionKey !== undefined
                  ? { sessionKey: shown(rule.view.sessionKey) }
                  : {}),
                ...(rule.view.atLatest !== undefined ? { atLatest: rule.view.atLatest } : {}),
              },
            }),
          ]
        : [];
      const { calls, destination } = setup({ clients });
      await deliver(destination, finished());
      expect(calls).toHaveLength(rule.outcome === "system" ? 1 : 0);
      const decision = mocks.logs.find(({ message }) => message === "native push decision");
      expect(decision?.meta).toMatchObject(
        rule.skip ? { decision: "skipped", reason: rule.skip } : { decision: "sent" },
      );
    });
  }

  it("keeps today's rule for a page that reports no session: in front means no push", async () => {
    await upsertNativePushRegistration(registration("phone", 1), stateDir);
    pair("phone");
    const { calls, destination } = setup({
      clients: [openClient("phone", { attentionPresence: { visible: true, atMs: Date.now() } })],
    });
    await deliver(destination, finished());
    expect(calls).toHaveLength(0);
    expect(
      mocks.logs.find(({ message }) => message === "native push decision")?.meta,
    ).toMatchObject({ decision: "skipped", reason: "present" });
  });

  it("clears a viewed session's alert once, on each of the viewer's phones that accepts a clear", async () => {
    await upsertNativePushRegistration(
      { ...registration("phone", 1), accepts: ["clear"] },
      stateDir,
    );
    await upsertNativePushRegistration(registration("tablet", 2), stateDir);
    await upsertNativePushRegistration(
      { ...registration("other", 3, "profile-bo"), accepts: ["clear"] },
      stateDir,
    );
    mocks.profiles.add("profile-bo");
    accountDefaults("profile-bo");
    pair("phone");
    pair("tablet");
    pair("other");
    const { calls, destination } = setup();
    await deliver(destination, finished());
    expect(calls).toHaveLength(3);
    await memory.settled();

    const viewer = {
      ...openClient("desk"),
      authenticatedUserProfile: { profileId: "profile-ana" },
    } as unknown as GatewayClient;
    const clears: RelayCall[] = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      clears.push({ url, body: JSON.parse(init.body as string) as Record<string, unknown> });
      return new Response("{}", { status: 200 });
    });
    const clear = async () =>
      (
        await withdrawViewedThread({
          viewer,
          sessionKey: SESSION,
          listClients: () => [],
          broadcast: () => {},
          getRuntimeConfig: () =>
            ({ gateway: { push: { native: { relayUrl: RELAY } } } }) as OpenClawConfig,
          baseDir: stateDir,
          fetchImpl,
        })
      ).phones;
    await expect(clear()).resolves.toBe(1);
    // Only the viewer's own phone that accepts clears is sent one; the other person's is not.
    expect(clears.map(({ body }) => body.token)).toEqual(["token-phone"]);
    expect(clears[0]?.body.kind).toBe("clear");
    expect(open(String(clears[0]?.body.sealed), deviceKey(1))).toEqual({
      v: 1,
      kind: "clear",
      thread: SESSION,
    });
    expect(mocks.logs).toContainEqual(
      expect.objectContaining({
        message: "native push clear",
        meta: expect.objectContaining({ decision: "skipped", reason: "clear-unsupported" }),
      }),
    );
    expect(
      memory.people.get("profile-bo")?.deliveries.map(({ device, thread }) => [device, thread]),
    ).toEqual([["other", SESSION]]);
    // A page that stays on the session repeats its report; the clear went out once.
    await expect(clear()).resolves.toBe(0);
    expect(clears).toHaveLength(1);
  });
});
