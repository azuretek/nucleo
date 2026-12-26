import { afterEach, expect, test } from "vitest";
import { NOTIFICATION_DELIVERY_PREFERENCES_KEY } from "../infra/notification-delivery-preferences.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { NOT_DEVICE_IN_USE, prepareDeviceInUseGate } from "./notification-device-in-use.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import { usersHandlers } from "./server-methods/users.js";

async function prefs(
  method: "users.prefs.get" | "users.prefs.set",
  profileId: string,
  params: object,
) {
  let result: { ok: boolean; payload?: unknown; error?: unknown } | undefined;
  await usersHandlers[method]!({
    req: {} as never,
    params: params as never,
    respond: (ok, payload, error) => {
      result = { ok, payload, error };
    },
    context: {} as never,
    client: {
      connect: { scopes: ["operator.read", "operator.write"] },
      authenticatedUserProfile: { profileId },
    } as never,
    isWebchatConnect: () => false,
  });
  return result;
}

afterEach(() => {
  closeOpenClawStateDatabaseForTest();
});

test("the Send to and Clear when viewed choices Settings saves are the ones delivery reads", async () => {
  const state = await createOpenClawTestState({ layout: "state-only", prefix: "delivery-prefs-" });
  try {
    const ana = ensureProfileForEmail("ana@example.test").id;
    const desk = {
      connId: "conn-desk",
      connect: { role: "operator", device: { id: "desk" } },
      attentionPresence: { visible: true, atMs: Date.now() },
      authenticatedUserProfile: { profileId: ana },
    } as unknown as GatewayClient;
    const phoneSkip = async () =>
      (await prepareDeviceInUseGate([desk]))({ deviceId: "phone", profileId: ana });

    await expect(phoneSkip()).resolves.toBeUndefined();
    const saved = { sendTo: "device-in-use", clearWhenViewed: "every-device" };
    await expect(
      prefs("users.prefs.set", ana, {
        entries: { [NOTIFICATION_DELIVERY_PREFERENCES_KEY]: saved },
      }),
    ).resolves.toEqual({ ok: true, payload: { status: "ok" }, error: undefined });
    await expect(
      prefs("users.prefs.get", ana, { keys: [NOTIFICATION_DELIVERY_PREFERENCES_KEY] }),
    ).resolves.toMatchObject({
      ok: true,
      payload: { status: "ok", entries: { [NOTIFICATION_DELIVERY_PREFERENCES_KEY]: saved } },
    });
    await expect(phoneSkip()).resolves.toBe(NOT_DEVICE_IN_USE);

    await prefs("users.prefs.set", ana, {
      entries: { [NOTIFICATION_DELIVERY_PREFERENCES_KEY]: { sendTo: "every-device" } },
    });
    await expect(phoneSkip()).resolves.toBeUndefined();
  } finally {
    await state.cleanup();
  }
});
