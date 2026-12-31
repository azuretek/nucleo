import { createDecipheriv } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  DEFAULT_NATIVE_PUSH_RELAY_URL,
  NATIVE_PUSH_SEALED_MAX,
  deleteNativePushRegistration,
  isNativePushKey,
  listNativePushRegistrations,
  nativePushClearNotice,
  nativePushNotice,
  registerNativePushWithRelay,
  resolveNativePushRelayUrl,
  sealNativePushNotice,
  sendNativePushThroughRelay,
  upsertNativePushRegistration,
  type NativePushRegistration,
} from "./push-native.js";

const KEY = Buffer.alloc(32, 7).toString("base64url");
let stateDir: string;

function relay(status: number, body: unknown) {
  return vi.fn(
    async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status }),
  );
}

function registration(overrides: Partial<NativePushRegistration> = {}): NativePushRegistration {
  return {
    deviceId: "phone",
    userProfileId: "profile-ana",
    platform: "ios",
    token: "token:abc",
    key: KEY,
    ticket: "v1.ticket",
    relayUrl: "https://relay.example.test/relay",
    registeredAtMs: 1,
    ...overrides,
  };
}

beforeEach(async () => {
  stateDir = await mkdtemp(path.join(os.tmpdir(), "native-push-store-"));
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

describe("native push relay settings", () => {
  it("uses the default relay when unset, a configured one, and none when null", () => {
    expect(resolveNativePushRelayUrl({} as OpenClawConfig)).toBe(DEFAULT_NATIVE_PUSH_RELAY_URL);
    expect(
      resolveNativePushRelayUrl({
        gateway: { push: { native: { relayUrl: "https://relay.example.test/relay/" } } },
      } as OpenClawConfig),
    ).toBe("https://relay.example.test/relay");
    expect(
      resolveNativePushRelayUrl({
        gateway: { push: { native: { relayUrl: null } } },
      } as OpenClawConfig),
    ).toBeNull();
  });

  it("accepts only a 32-byte base64url key", () => {
    expect(isNativePushKey(KEY)).toBe(true);
    expect(isNativePushKey(Buffer.alloc(31, 7).toString("base64url"))).toBe(false);
    expect(isNativePushKey(`${KEY.slice(0, 42)}+`)).toBe(false);
  });
});

describe("sealing", () => {
  it("seals a notice the phone opens with its key, as nonce, ciphertext and tag", () => {
    const notice = nativePushNotice({
      category: "agent-question",
      title: "Taxes 2026",
      subtitle: "Wren",
      body: "Which year?",
      tag: "openclaw-question-q-1",
      path: "ask/q-1",
    });
    const bytes = Buffer.from(sealNativePushNotice(KEY, notice), "base64url");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      Buffer.from(KEY, "base64url"),
      bytes.subarray(0, 12),
    );
    decipher.setAuthTag(bytes.subarray(-16));
    const plain = Buffer.concat([
      decipher.update(bytes.subarray(12, -16)),
      decipher.final(),
    ]).toString("utf8");
    expect(JSON.parse(plain)).toEqual(notice);
  });

  it("adds the subtitle only when there is one, within version 1", () => {
    const base = {
      category: "agent-finished",
      title: "Taxes 2026",
      body: "Reply ready",
      tag: "tag",
      path: "chat/research/taxes?run=run-7",
    };
    // An app that does not read the subtitle still finds the title and body where they were.
    expect(nativePushNotice(base)).toEqual({ v: 1, ...base });
    expect(nativePushNotice({ ...base, subtitle: "Wren" })).toEqual({
      v: 1,
      ...base,
      subtitle: "Wren",
    });
    expect(nativePushNotice({ ...base, subtitle: "w".repeat(200) }).subtitle).toHaveLength(80);
  });

  it("names the session's thread and how strongly it interrupts, within version 1", () => {
    const base = {
      category: "approval-requested",
      title: "Taxes 2026",
      body: "Approval needed",
      tag: "openclaw-approval-appr-1",
      path: "approve/appr-1",
      sessionKey: "agent:research:taxes",
    };
    expect(
      nativePushNotice({ ...base, thread: base.sessionKey, interruption: "time-sensitive" }),
    ).toEqual({ v: 1, ...base, thread: base.sessionKey, interruption: "time-sensitive" });
    // Without them the notice is exactly what an older shell has always opened.
    expect(nativePushNotice(base)).toEqual({ v: 1, ...base });
  });

  it("seals a clear notice that carries no copy, only the thread to clear", () => {
    const sealed = sealNativePushNotice(KEY, nativePushClearNotice("agent:research:taxes"));
    const bytes = Buffer.from(sealed, "base64url");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      Buffer.from(KEY, "base64url"),
      bytes.subarray(0, 12),
    );
    decipher.setAuthTag(bytes.subarray(-16));
    const plain = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
    expect(JSON.parse(plain.toString("utf8"))).toEqual({
      v: 1,
      kind: "clear",
      thread: "agent:research:taxes",
    });
  });

  it("bounds the copy so the sealed notice fits the relay's limit", () => {
    const notice = nativePushNotice({
      category: "agent-finished",
      title: "t".repeat(400),
      body: "b".repeat(5000),
      tag: "tag",
      path: "chat/research/taxes?run=run-7",
    });
    expect(notice.body).toHaveLength(600);
    expect(notice.body.endsWith("\u2026")).toBe(true);
    expect(sealNativePushNotice(KEY, notice).length).toBeLessThanOrEqual(NATIVE_PUSH_SEALED_MAX);
  });
});

describe("relay calls", () => {
  it("registers a token for a ticket", async () => {
    const fetchImpl = relay(200, { ticket: "v1.mac" });
    await expect(
      registerNativePushWithRelay({
        relayUrl: "https://relay.example.test/relay",
        token: "token:abc",
        platform: "ios",
        fetchImpl,
      }),
    ).resolves.toEqual({ ok: true, ticket: "v1.mac" });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://relay.example.test/relay/register");
    expect(JSON.parse(fetchImpl.mock.calls[0]?.[1].body as string)).toEqual({
      token: "token:abc",
      platform: "ios",
    });
    expect(fetchImpl.mock.calls[0]?.[1].redirect).toBe("manual");
  });

  it("reports a token that reaches no phone, and a refusal", async () => {
    await expect(
      registerNativePushWithRelay({
        relayUrl: "https://relay.example.test/relay",
        token: "t",
        platform: "ios",
        fetchImpl: relay(410, { error: "gone" }),
      }),
    ).resolves.toEqual({ ok: false, reason: "token-gone" });
    await expect(
      registerNativePushWithRelay({
        relayUrl: "https://relay.example.test/relay",
        token: "t",
        platform: "ios",
        fetchImpl: relay(500, { error: "upstream" }),
      }),
    ).resolves.toMatchObject({ ok: false, reason: "relay-refused" });
  });

  it("hands the relay only the token, the ticket and the sealed bytes", async () => {
    const fetchImpl = relay(200, { ok: true });
    await expect(
      sendNativePushThroughRelay({ registration: registration(), sealed: "c2VhbGVk", fetchImpl }),
    ).resolves.toEqual({ result: "sent", status: 200 });
    expect(JSON.parse(fetchImpl.mock.calls[0]?.[1].body as string)).toEqual({
      token: "token:abc",
      ticket: "v1.ticket",
      sealed: "c2VhbGVk",
    });
    await expect(
      sendNativePushThroughRelay({
        registration: registration(),
        sealed: "c2VhbGVk",
        fetchImpl: relay(410, {}),
      }),
    ).resolves.toMatchObject({ result: "gone" });
  });

  it("tells the relay a clear notice is one, so it can be sent as a background push", async () => {
    const fetchImpl = relay(200, { ok: true });
    await sendNativePushThroughRelay({
      registration: registration(),
      sealed: "c2VhbGVk",
      kind: "clear",
      fetchImpl,
    });
    expect(JSON.parse(fetchImpl.mock.calls[0]?.[1].body as string)).toEqual({
      token: "token:abc",
      ticket: "v1.ticket",
      sealed: "c2VhbGVk",
      kind: "clear",
    });
  });
});

describe("registration store", () => {
  it("keeps one registration per device in an owner-only file", async () => {
    await upsertNativePushRegistration(registration(), stateDir);
    await upsertNativePushRegistration(registration({ token: "token:new" }), stateDir);
    await upsertNativePushRegistration(registration({ deviceId: "tablet" }), stateDir);
    const stored = await listNativePushRegistrations(stateDir);
    expect(stored.map((r) => [r.deviceId, r.token])).toEqual([
      ["phone", "token:new"],
      ["tablet", "token:abc"],
    ]);
    const mode = (await stat(path.join(stateDir, "push", "native-registrations.json"))).mode;
    expect(mode & 0o077).toBe(0);
  });

  it("keeps the notices a shell accepts, and drops a kind this Gateway does not send", async () => {
    await upsertNativePushRegistration(registration({ accepts: ["clear"] }), stateDir);
    await expect(listNativePushRegistrations(stateDir)).resolves.toEqual([
      registration({ accepts: ["clear"] }),
    ]);
    await upsertNativePushRegistration(
      { ...registration(), accepts: ["dance"] as unknown as NativePushRegistration["accepts"] },
      stateDir,
    );
    await expect(listNativePushRegistrations(stateDir)).resolves.toEqual([registration()]);
  });

  it("keeps the app a registration names across a restart, and drops one in another shape", async () => {
    const client = { id: "nucleo-mobile", product: "Núcleo", version: "0.0.1-dev.450" };
    await upsertNativePushRegistration(registration({ client }), stateDir);
    await expect(listNativePushRegistrations(stateDir)).resolves.toEqual([
      registration({ client }),
    ]);
    await upsertNativePushRegistration(
      {
        ...registration(),
        client: {
          id: "nucleo-mobile",
          version: 450,
        } as unknown as NativePushRegistration["client"],
      },
      stateDir,
    );
    await expect(listNativePushRegistrations(stateDir)).resolves.toEqual([registration()]);
  });

  it("never lets a stale token remove a registration the phone has renewed", async () => {
    await upsertNativePushRegistration(registration({ token: "token:new" }), stateDir);
    await expect(
      deleteNativePushRegistration("phone", { token: "token:abc", baseDir: stateDir }),
    ).resolves.toBe(false);
    await expect(deleteNativePushRegistration("phone", { baseDir: stateDir })).resolves.toBe(true);
    await expect(listNativePushRegistrations(stateDir)).resolves.toEqual([]);
  });
});
