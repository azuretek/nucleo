import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACTIVATION_CONTROL_SOCKET_ENV,
  releaseGatewayActivationListener,
} from "./activation-status-release.js";
import {
  GATEWAY_ACTIVATION_BOOT_STEP,
  GATEWAY_BOOT_PENDING_REASON,
} from "./activation-status-server.js";
import { startGatewayBootStatus } from "./gateway-boot-status.js";

const cleanups: Array<() => Promise<void>> = [];
const IN_TESTS = { VITEST: "1", OPENCLAW_GATEWAY_BOOT_STATUS_IN_TESTS: "1" };

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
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

async function bindsCleanly(port: number): Promise<boolean> {
  const server = net.createServer();
  const bound = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => resolve(true));
  });
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  return bound;
}

async function start(env: NodeJS.ProcessEnv, port: number) {
  const close = await startGatewayBootStatus({
    port,
    cfg: { gateway: { bind: "loopback" } },
    env,
    now: () => 50_000,
  });
  if (close) {
    cleanups.push(close);
  }
  return close;
}

describe("gateway boot status listener", () => {
  it("answers starting while the gateway loads, until the bind frees the port", async () => {
    const port = await freePort();
    expect(await start({ ...IN_TESTS }, port)).toBeDefined();

    const response = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      ok: false,
      status: "starting",
      pendingReason: GATEWAY_BOOT_PENDING_REASON,
      uptimeMs: 0,
      step: GATEWAY_ACTIVATION_BOOT_STEP,
      stepElapsedMs: 0,
    });
    expect(await bindsCleanly(port)).toBe(false);

    expect(await releaseGatewayActivationListener({})).toBe("released");
    expect(await bindsCleanly(port)).toBe(true);
    // Released once; a later bind in the same process has nothing to free.
    expect(await releaseGatewayActivationListener({})).toBe("absent");
  });

  it("leaves the port to a container activation listener that still holds it", async () => {
    const port = await freePort();
    expect(
      await start({ ...IN_TESTS, [ACTIVATION_CONTROL_SOCKET_ENV]: "/tmp/activation.sock" }, port),
    ).toBeUndefined();
    expect(await bindsCleanly(port)).toBe(true);
  });

  it("stays off when the activation status is switched off", async () => {
    const port = await freePort();
    expect(await start({ ...IN_TESTS, OPENCLAW_ACTIVATION_STATUS: "0" }, port)).toBeUndefined();
    expect(await bindsCleanly(port)).toBe(true);
  });

  it("binds nothing and blocks nothing when the port is already taken", async () => {
    const port = await freePort();
    const holder = net.createServer();
    await new Promise<void>((resolve) => {
      holder.listen({ host: "127.0.0.1", port }, resolve);
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          holder.close(() => resolve());
        }),
    );
    expect(await start({ ...IN_TESTS }, port)).toBeUndefined();
    expect(await releaseGatewayActivationListener({})).toBe("absent");
  });
});
