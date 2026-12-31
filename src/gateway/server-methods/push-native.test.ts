import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import type { NativePushRegistration } from "../../infra/push-native.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { pushHandlers } from "./push.js";

const mocks = vi.hoisted(() => ({
  stored: new Map<string, NativePushRegistration>(),
  register: vi.fn(),
}));

// mock-isolation: registrations live in a test table and the relay is a fake, so no file or network.
vi.mock("../../infra/push-native.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/push-native.js")>()),
  registerNativePushWithRelay: mocks.register,
  loadNativePushRegistration: async (deviceId: string) => mocks.stored.get(deviceId),
  upsertNativePushRegistration: async (registration: NativePushRegistration) => {
    mocks.stored.set(registration.deviceId, registration);
  },
  deleteNativePushRegistration: async (deviceId: string) => mocks.stored.delete(deviceId),
}));
// mock-isolation: no profile storage is opened by these handlers' guards.
vi.mock("../../state/user-channel-identity-operations.js", () => ({
  prepareUserProfileSelectionAuthority: vi.fn(async (profileId: string) => ({
    profileId,
    isCurrent: () => true,
  })),
}));

const KEY = Buffer.alloc(32, 9).toString("base64url");
const RELAY = "https://relay.example.test/relay";
const relayConfig = { gateway: { push: { native: { relayUrl: RELAY } } } };

type RespondCall = [boolean, unknown?, { code: string; message: string; details?: unknown }?];

function phone(options: { deviceId?: string; profileId?: string } = {}) {
  return {
    connect: {
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      device: options.deviceId === undefined ? { id: "phone" } : { id: options.deviceId },
    },
    ...(options.profileId ? { authenticatedUserProfile: { profileId: options.profileId } } : {}),
  } as never;
}

async function call(
  method: "push.native.register" | "push.native.unregister" | "push.presence.set",
  params: Record<string, unknown>,
  options: { client?: unknown; config?: Record<string, unknown> } = {},
) {
  const respond = vi.fn();
  await pushHandlers[method]({
    params,
    respond,
    context: createDirectChatContext({
      getRuntimeConfig: () => (options.config ?? relayConfig) as never,
    }),
    client: (options.client ?? phone({ profileId: "profile-ana" })) as never,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as RespondCall;
}

const params = { token: "fcm:token-1", platform: "ios", key: KEY };

beforeEach(() => {
  mocks.stored.clear();
  mocks.register.mockReset();
  mocks.register.mockResolvedValue({ ok: true, ticket: "v1.ticket-1" });
});

describe("push.native.register", () => {
  it("registers the requesting device with the relay and keeps one registration for it", async () => {
    const [ok, payload] = await call("push.native.register", params);
    expect(ok).toBe(true);
    expect(payload).toEqual({ registered: true, platform: "ios" });
    expect(mocks.register).toHaveBeenCalledWith({
      relayUrl: RELAY,
      token: "fcm:token-1",
      platform: "ios",
    });
    expect(mocks.stored.get("phone")).toMatchObject({
      deviceId: "phone",
      userProfileId: "profile-ana",
      token: "fcm:token-1",
      key: KEY,
      ticket: "v1.ticket-1",
      relayUrl: RELAY,
    });
  });

  it("keeps the notices a shell accepts beyond alerts, and none for a shell that names none", async () => {
    await call("push.native.register", { ...params, accepts: ["clear", "clear"] });
    expect(mocks.stored.get("phone")?.accepts).toEqual(["clear"]);
    await call("push.native.register", params);
    expect(mocks.stored.get("phone")).not.toHaveProperty("accepts");
    const [ok] = await call("push.native.register", { ...params, accepts: ["dance"] });
    expect(ok).toBe(false);
  });

  it("keeps the app a shell names with its registration, and never hands it to the relay", async () => {
    const client = { id: "nucleo-mobile", product: "Núcleo", version: "0.0.1-dev.450" };
    const [ok] = await call("push.native.register", { ...params, client });
    expect(ok).toBe(true);
    expect(mocks.stored.get("phone")?.client).toEqual(client);
    expect(mocks.register).toHaveBeenCalledWith({
      relayUrl: RELAY,
      token: "fcm:token-1",
      platform: "ios",
    });
    // A later registration that names no app leaves no earlier app behind.
    await call("push.native.register", params);
    expect(mocks.stored.get("phone")).not.toHaveProperty("client");
  });

  it("refuses an app named in another shape", async () => {
    for (const client of [
      { id: "nucleo-mobile", version: "0.0.1-dev.450" },
      { id: "nucleo-mobile", product: "Núcleo", version: "x".repeat(65) },
      { id: "nucleo-mobile", product: "Núcleo", version: "1", commit: "abc1234" },
    ]) {
      const [ok] = await call("push.native.register", { ...params, client });
      expect(ok).toBe(false);
    }
    expect(mocks.stored.size).toBe(0);
  });

  it("keeps the ticket when the same token registers again with a new key", async () => {
    await call("push.native.register", params);
    const renewed = Buffer.alloc(32, 3).toString("base64url");
    await call("push.native.register", { ...params, key: renewed });
    expect(mocks.register).toHaveBeenCalledTimes(1);
    expect(mocks.stored.get("phone")).toMatchObject({ key: renewed, ticket: "v1.ticket-1" });
  });

  it("asks the relay again for a new token", async () => {
    await call("push.native.register", params);
    mocks.register.mockResolvedValue({ ok: true, ticket: "v1.ticket-2" });
    await call("push.native.register", { ...params, token: "fcm:token-2" });
    expect(mocks.register).toHaveBeenCalledTimes(2);
    expect(mocks.stored.get("phone")).toMatchObject({
      token: "fcm:token-2",
      ticket: "v1.ticket-2",
    });
  });

  it("refuses a connection without a paired device", async () => {
    const [ok, , error] = await call("push.native.register", params, {
      client: { connect: { role: "operator", scopes: ["operator.write"] } },
    });
    expect(ok).toBe(false);
    expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(mocks.stored.size).toBe(0);
  });

  it("refuses when native push is switched off", async () => {
    const [ok, , error] = await call("push.native.register", params, {
      config: { gateway: { push: { native: { relayUrl: null } } } },
    });
    expect(ok).toBe(false);
    expect(error?.code).toBe(ErrorCodes.UNAVAILABLE);
    expect(mocks.register).not.toHaveBeenCalled();
  });

  it("stores nothing for a token the relay reports gone", async () => {
    mocks.register.mockResolvedValue({ ok: false, reason: "token-gone" });
    const [ok, , error] = await call("push.native.register", params);
    expect(ok).toBe(false);
    expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(mocks.stored.size).toBe(0);
  });

  it("refuses a key that is not 32 bytes", async () => {
    const [ok] = await call("push.native.register", { ...params, key: "short" });
    expect(ok).toBe(false);
    expect(mocks.register).not.toHaveBeenCalled();
  });
});

describe("push.presence.set", () => {
  it("keeps the session a page shows and whether its latest message is in view", async () => {
    const shown = { ...(phone() as object), connId: "conn-1" } as Record<string, unknown>;
    const session = "agent:main:dashboard:session-a";
    await call(
      "push.presence.set",
      { visible: true, sessionKey: session, atLatest: false },
      { client: shown },
    );
    expect(shown.attentionPresence).toMatchObject({
      visible: true,
      sessionKey: session,
      atLatest: false,
    });
    await call("push.presence.set", { visible: true, sessionKey: null }, { client: shown });
    expect(shown.attentionPresence).toMatchObject({ visible: true, sessionKey: null });
    expect(shown.attentionPresence).not.toHaveProperty("atLatest");
    // An older page says only whether it is visible, and is recorded as before.
    await call("push.presence.set", { visible: true }, { client: shown });
    expect(shown.attentionPresence).not.toHaveProperty("sessionKey");
    const [badOk] = await call(
      "push.presence.set",
      { visible: true, sessionKey: "" },
      { client: shown },
    );
    expect(badOk).toBe(false);
  });

  it("keeps the page's latest visibility report on its own connection only", async () => {
    const shown = { ...(phone() as object), connId: "conn-1" } as Record<string, unknown>;
    const other = { ...(phone() as object), connId: "conn-2" } as Record<string, unknown>;
    const before = Date.now();
    await expect(call("push.presence.set", { visible: true }, { client: shown })).resolves.toEqual([
      true,
      { visible: true },
      undefined,
    ]);
    expect(shown.attentionPresence).toEqual({ visible: true, atMs: expect.any(Number) });
    expect((shown.attentionPresence as { atMs: number }).atMs).toBeGreaterThanOrEqual(before);
    await call("push.presence.set", { visible: false }, { client: shown });
    expect(shown.attentionPresence).toMatchObject({ visible: false });
    expect(other.attentionPresence).toBeUndefined();
  });

  it("refuses a report that does not say visible or hidden, or has no connection", async () => {
    const shown = { ...(phone() as object), connId: "conn-1" } as Record<string, unknown>;
    const [badOk] = await call("push.presence.set", { visible: "yes" }, { client: shown });
    expect(badOk).toBe(false);
    expect(shown.attentionPresence).toBeUndefined();
    const [ok, , error] = await call("push.presence.set", { visible: true }, { client: phone() });
    expect(ok).toBe(false);
    expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
  });
});

describe("push.native.unregister", () => {
  it("removes only the requesting device's registration", async () => {
    await call("push.native.register", params);
    await call("push.native.register", params, {
      client: phone({ deviceId: "tablet", profileId: "profile-ana" }),
    });
    const [ok, payload] = await call("push.native.unregister", {});
    expect(ok).toBe(true);
    expect(payload).toEqual({ removed: true });
    expect([...mocks.stored.keys()]).toEqual(["tablet"]);
  });
});
