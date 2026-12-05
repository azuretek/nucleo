import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { isRetryableGatewayStartupUnavailableError } from "../../packages/gateway-protocol/src/startup-unavailable.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  GATEWAY_ACTIVATION_BOOT_STEP,
  gatewayActivationConnectMessage,
  GATEWAY_ACTIVATION_PAGE,
  GATEWAY_ACTIVATION_PENDING_REASON,
  startGatewayActivationStatus,
  type GatewayActivationStatus,
} from "./activation-status-server.js";

const open: GatewayActivationStatus[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((status) => status.close()));
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  return port;
}

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activation-status-"));
  dirs.push(dir);
  return dir;
}

async function start(params: { cfg?: OpenClawConfig; port?: number; progress?: object } = {}) {
  const port = params.port ?? (await freePort());
  const progressFile = path.join(tempDir(), "progress.json");
  if (params.progress) {
    fs.writeFileSync(progressFile, JSON.stringify(params.progress));
  }
  const status = await startGatewayActivationStatus({
    cfg: params.cfg ?? { gateway: { bind: "loopback" } },
    env: {},
    commandOptions: ["--port", String(port)],
    progressFile,
    now: () => 50_000,
  });
  if (status) {
    open.push(status);
  }
  return { status, port };
}

describe("gateway activation status listener", () => {
  it("answers every probe with the gateway's starting contract and the running step", async () => {
    const { status, port } = await start({
      progress: { step: "Legacy state", stepStartedAtMs: 20_000 },
    });
    expect(status).toBeDefined();
    for (const probe of ["/healthz", "/readyz", "/startupz"]) {
      const response = await fetch(`http://127.0.0.1:${port}${probe}`);
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
      expect(await response.json()).toEqual({
        ok: false,
        status: "starting",
        pendingReason: GATEWAY_ACTIVATION_PENDING_REASON,
        uptimeMs: 0,
        step: "Legacy state",
        stepElapsedMs: 30_000,
      });
    }
    const browser = await fetch(`http://127.0.0.1:${port}/chat`, {
      headers: { accept: "text/html" },
    });
    expect(browser.status).toBe(503);
    expect(browser.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await browser.text()).toBe(GATEWAY_ACTIVATION_PAGE);
    const page = await fetch(`http://127.0.0.1:${port}/chat`);
    expect(page.status).toBe(503);
    expect(await page.json()).toEqual({
      ok: false,
      status: "starting",
      pendingReason: GATEWAY_ACTIVATION_PENDING_REASON,
    });
  });

  it("refuses a WebSocket connect with the retryable startup error clients already retry on", async () => {
    const { port } = await start();
    const socket = new WebSocket(`ws://127.0.0.1:${port}`);
    const frames: Array<Record<string, unknown>> = [];
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      socket.on("close", (code, reason) => resolve({ code, reason: String(reason) }));
    });
    socket.on("message", (raw) => {
      const frame = JSON.parse((raw as Buffer).toString("utf8")) as Record<string, unknown>;
      frames.push(frame);
      if (frame.event === "connect.challenge") {
        socket.send(
          JSON.stringify({ type: "req", id: "connect-1", method: "connect", params: {} }),
        );
      }
    });
    expect(await closed).toEqual({ code: 1013, reason: "gateway starting" });
    expect(frames[0]).toMatchObject({ type: "event", event: "connect.challenge" });
    expect((frames[0]?.payload as { nonce?: string } | undefined)?.nonce).toMatch(/\S/);
    const response = frames[1] as { type: string; id: string; ok: boolean; error: unknown };
    expect(response).toMatchObject({ type: "res", id: "connect-1", ok: false });
    expect(response.error).toMatchObject({
      code: "UNAVAILABLE",
      retryable: true,
      retryAfterMs: 2000,
      message: "gateway starting: startup repairs are running (0s so far); retry shortly",
      details: { phase: GATEWAY_ACTIVATION_PENDING_REASON },
    });
    expect(isRetryableGatewayStartupUnavailableError(response.error)).toBe(true);
  });

  it("tells a client when repairs are done and the gateway itself is loading", () => {
    expect(gatewayActivationConnectMessage(10_000, 75_000, GATEWAY_ACTIVATION_BOOT_STEP)).toBe(
      "gateway starting: startup repairs are done and the gateway is loading (65s so far); retry shortly",
    );
    expect(gatewayActivationConnectMessage(10_000, 75_000, "Legacy state")).toBe(
      "gateway starting: startup repairs are running (65s so far); retry shortly",
    );
  });

  it("releases the port on close so the gateway can bind it", async () => {
    const { status, port } = await start();
    await status?.close();
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: "127.0.0.1", port, exclusive: true }, () => resolve());
    });
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it("binds nothing and never throws when the port is taken", async () => {
    const holder = net.createServer();
    await new Promise<void>((resolve) => {
      holder.listen(0, "127.0.0.1", resolve);
    });
    const { port } = holder.address() as net.AddressInfo;
    try {
      expect((await start({ port })).status).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => {
        holder.close(() => resolve());
      });
    }
  });

  it("does not create TLS material and stays silent when the gateway's certificate is missing", async () => {
    const dir = tempDir();
    const certPath = path.join(dir, "gateway-cert.pem");
    const keyPath = path.join(dir, "gateway-key.pem");
    const { status } = await start({
      cfg: { gateway: { bind: "loopback", tls: { enabled: true, certPath, keyPath } } },
    });
    expect(status).toBeUndefined();
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
