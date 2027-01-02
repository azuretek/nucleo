import { X509Certificate, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Agent, fetch } from "undici";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { acquireGatewayTestClient } from "../../test/helpers/gateway-client.js";
import { runCleanups } from "../../test/helpers/qa-gateway-cleanup.js";
import { captureRuntimeConfigAsyncReader } from "../config/io.js";
import { readSessionSubmittedInput } from "../config/sessions/session-accessor.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.sqlite-entry.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { listDirectoryTreeStrict } from "../infra/directory-walk.js";
import { readPersistedMediaFacts } from "../media/media-facts.js";
import { resolveMediaReferenceLocalPath } from "../media/media-reference.js";
import { ensureMediaDir } from "../media/store.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import type { GatewayClient } from "./client.js";
import { startGatewayServer } from "./server.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";
import { startClaimedGateway } from "./test-helpers.listener.js";

type Staged = { id: string; ticket: string };
type Status = Record<string, "ready" | "expired" | "missing">;

const DAY_MS = 24 * 60 * 60_000;
const MAX_FILE_BYTES = 40_000_000;
// The suite configures gateway.uploads.stagingMaxMb, so the cap test proves the key is read.
const STAGING_MAX_MB = 100;
const PER_USER_CAP_BYTES = STAGING_MAX_MB * 1024 * 1024;
const token = "synthetic-staging-test";
const sessionKey = "agent:main:attachment-staging";
const sessionId = "attachment-staging";

// Staging is bound to the principal and the session, never to a connection, so every test
// reaches its staged files from a connection other than the one that staged them, the way a
// page reload does. One Gateway serves the file; the restart tests replace it in place.
describe("Gateway attachment staging", () => {
  const cleanups: Array<() => Promise<void>> = [];
  let state: OpenClawTestState;
  let claim: Awaited<ReturnType<typeof acquireTestPortBlock>>;
  let server: Awaited<ReturnType<typeof startGatewayServer>> | undefined;
  let dispatcher: Agent;
  let cert: string;
  let mediaDir: string;

  const start = () =>
    startClaimedGateway(claim, () =>
      startGatewayServer(claim.port, {
        bind: "loopback",
        auth: { mode: "token", token },
        controlUiEnabled: false,
        sidecarStartup: "defer",
      }),
    );
  const restart = async () => {
    await server?.close({ reason: "staging restart proof" });
    server = await start();
  };
  const connect = async () => {
    const client = await acquireGatewayTestClient(
      {
        url: "wss://127.0.0.1:" + claim.port,
        token,
        tlsFingerprint: new X509Certificate(cert).fingerprint256,
        clientName: "test",
        mode: "test",
        scopes: ["operator.admin"],
        deviceIdentity: loadOrCreateDeviceIdentity({
          path: state.statePath("test-device", "client", "credentials.sqlite"),
        }),
      },
      {
        timeoutMs: 10000,
        timeoutMessage: "Gateway connect timed out",
        closeMessage: "Gateway closed",
      },
    );
    cleanups.push(() => client.stopAndWait());
    return client;
  };
  const begin = (client: GatewayClient, size: number, fileName = "notes.txt") =>
    client.request<Staged>("chat.staging.begin", {
      sessionKey,
      size,
      contentType: "text/plain",
      fileName,
    });
  const upload = (ticket: string, body: Buffer) =>
    fetch("https://127.0.0.1:" + claim.port + "/gateway/api/chat/attachment-upload", {
      method: "PUT",
      headers: {
        Authorization: "Basic cHJveHk6cGFzcw==",
        "X-OpenClaw-Gateway-Authorization": "Bearer " + ticket,
      },
      body,
      dispatcher,
    });
  const stage = async (client: GatewayClient, body: Buffer, fileName?: string) => {
    const staged = await begin(client, body.length, fileName);
    expect((await upload(staged.ticket, body)).status).toBe(204);
    return staged.id;
  };
  const status = (client: GatewayClient, ids: string[]) =>
    client.request<Status>("chat.staging.status", { sessionKey, ids });
  const remove = (client: GatewayClient, ids: string[]) =>
    client.request("chat.staging.delete", { sessionKey, ids });
  const posted = async (client: GatewayClient, text: string) => {
    const history = await client.request<{ messages: Array<{ role: string; content: unknown }> }>(
      "chat.history",
      { sessionKey },
    );
    return history.messages.filter(
      (row) => row.role === "user" && JSON.stringify(row).includes(text),
    ).length;
  };
  const held = async () => {
    const entries = await listDirectoryTreeStrict(mediaDir).catch(() => []);
    return entries
      .filter((entry) => entry.dirent.isFile())
      .map((entry) => path.join(mediaDir, entry.relativePath));
  };
  const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");

  beforeAll(async () => {
    state = await createOpenClawTestState({
      label: "chat-attachment-staging",
      env: { ...KERNEL_TEST_ENV, OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
    });
    cleanups.push(() => state.cleanup());
    claim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
    cleanups.push(async () => claim.release());
    const certPath = state.statePath("tls", "cert.pem"),
      keyPath = state.statePath("tls", "key.pem");
    await state.writeConfig({
      agents: { defaults: { workspace: state.workspaceDir } },
      gateway: {
        auth: { mode: "token", token },
        controlUi: { enabled: false, basePath: "/gateway" },
        tls: { enabled: true, certPath, keyPath },
        uploads: { stagingMaxMb: STAGING_MAX_MB },
      },
    });
    await captureRuntimeConfigAsyncReader()();
    await replaceSessionEntry(
      { agentId: "main", sessionKey, env: state.env },
      { sessionId, updatedAt: Date.now() },
    );
    server = await start();
    cleanups.push(async () => server?.close({ reason: "attachment staging proof" }));
    cert = await readFile(certPath, "utf8");
    dispatcher = new Agent({ connect: { ca: cert, servername: "openclaw-gateway" } });
    cleanups.push(() => dispatcher.close());
    mediaDir = await ensureMediaDir();
  }, 60000);

  afterAll(() => runCleanups(cleanups, "attachment staging cleanup"), 60000);

  // Control: this passes or fails on main without any staging code, and says whether the
  // duplicate check already outlives a restart, which bounds the auto-resend age limit.
  test("a resend with the same idempotencyKey after a Gateway restart posts once", async () => {
    const message = { sessionKey, idempotencyKey: "plain-resend", message: "Plain resend" };
    const before = await connect();
    await before.request("chat.send", message);
    // The first history read on a cold session can take several seconds.
    await expect
      .poll(() => posted(before, "Plain resend"), { timeout: 30000, interval: 250 })
      .toBe(1);
    await before.stopAndWait();
    await restart();
    const after = await connect();
    await after.request("chat.send", message);
    await expect
      .poll(() => posted(after, "Plain resend"), { timeout: 30000, interval: 250 })
      .toBe(1);
    // A second post would arrive after the count first reads 1, so hold the read open briefly.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 3000);
    });
    expect(await posted(after, "Plain resend")).toBe(1);
  }, 60000);

  test("a file staged before a reload is sent from the new connection exactly once", async () => {
    const bytes = Buffer.from("staged attachment body ".repeat(4096));
    const first = await connect();
    const stagedId = await stage(first, bytes);
    await first.stopAndWait();

    const second = await connect();
    expect(await status(second, [stagedId])).toEqual({ [stagedId]: "ready" });
    const message = {
      sessionKey,
      idempotencyKey: "reload-mid-send",
      message: "Read my staged notes",
      attachments: [{ stagedId }],
    };
    await second.request("chat.send", message);
    await second.request("chat.send", message);
    await expect
      .poll(() => posted(second, "Read my staged notes"), { timeout: 30000, interval: 250 })
      .toBe(1);
    const accepted = await readSessionSubmittedInput(
      { agentId: "main", sessionKey, sessionId },
      message.idempotencyKey + ":user",
    );
    const media = readPersistedMediaFacts(accepted!);
    expect(media).toMatchObject([
      { fileName: "notes.txt", contentType: "text/plain", sizeBytes: bytes.length },
    ]);
    const original = await readFile(await resolveMediaReferenceLocalPath(media![0]!.url!));
    expect(digest(original)).toBe(digest(bytes));

    // The resend after a restart finds its staged id already claimed by this same message and
    // returns the original acknowledgement rather than failing or posting again.
    await second.stopAndWait();
    await restart();
    const third = await connect();
    await third.request("chat.send", message);
    await expect
      .poll(() => posted(third, "Read my staged notes"), { timeout: 30000, interval: 250 })
      .toBe(1);
  }, 60000);

  test("sending consumes the staged file, so no other message can claim it", async () => {
    const client = await connect();
    const stagedId = await stage(client, Buffer.from("consumed once"));
    await client.request("chat.send", {
      sessionKey,
      idempotencyKey: "consumes",
      message: "Consume it",
      attachments: [{ stagedId }],
    });
    expect(await status(client, [stagedId])).toEqual({ [stagedId]: "missing" });
    await expect(
      client.request("chat.send", {
        sessionKey,
        idempotencyKey: "another-message",
        message: "Do not post",
        attachments: [{ stagedId }],
      }),
    ).rejects.toThrow(/no longer available/);
  }, 60000);

  test("a staged file survives a Gateway restart", async () => {
    const before = await connect();
    const stagedId = await stage(before, Buffer.from("kept across restart"));
    await before.stopAndWait();
    await restart();
    const after = await connect();
    expect(await status(after, [stagedId])).toEqual({ [stagedId]: "ready" });
    await remove(after, [stagedId]);
  }, 60000);

  test("removing an attachment deletes its record and its bytes", async () => {
    const client = await connect();
    const before = (await held()).length;
    const stagedId = await stage(client, Buffer.from("removed before send"));
    expect((await held()).length).toBe(before + 1);
    await remove(client, [stagedId]);
    expect(await status(client, [stagedId])).toEqual({ [stagedId]: "missing" });
    expect((await held()).length).toBe(before);
  }, 60000);

  test("the configured per-user cap refuses at begin, before any byte is written", async () => {
    const client = await connect();
    const reserved: string[] = [];
    for (let total = MAX_FILE_BYTES; total <= PER_USER_CAP_BYTES; total += MAX_FILE_BYTES) {
      reserved.push((await begin(client, MAX_FILE_BYTES, "big.bin")).id);
    }
    const files = (await held()).length;
    await expect(begin(client, MAX_FILE_BYTES, "big.bin")).rejects.toThrow(/staging limit/);
    expect((await held()).length).toBe(files);
    await remove(client, reserved);
    const freed = await begin(client, MAX_FILE_BYTES, "big.bin");
    await remove(client, [freed.id]);
  }, 60000);

  test("an upload that fails frees its room at once instead of holding it for a day", async () => {
    const client = await connect();
    const staged = await begin(client, 10);
    expect((await upload(staged.ticket, Buffer.from("short"))).status).toBe(400);
    expect(await status(client, [staged.id])).toEqual({ [staged.id]: "missing" });
  }, 60000);

  test("a file unused for 24 hours is swept with its bytes; a touched one is kept", async () => {
    const client = await connect();
    const stale = await stage(client, Buffer.from("never sent"));
    const fresh = await stage(client, Buffer.from("touched later"));
    const files = (await held()).length;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + DAY_MS - 60_000 });
    try {
      // A status check is what a draft does when it becomes active; it refreshes last-touched.
      expect(await status(client, [fresh])).toEqual({ [fresh]: "ready" });
      vi.setSystemTime(Date.now() + 2 * 60_000);
      const { sweepChatAttachmentStaging } = await import("./chat-attachment-staging.js");
      await sweepChatAttachmentStaging();
    } finally {
      vi.useRealTimers();
    }
    expect(await status(client, [stale, fresh])).toEqual({
      [stale]: "expired",
      [fresh]: "ready",
    });
    expect((await held()).length).toBe(files - 1);
    await remove(client, [fresh]);
  }, 60000);
});
