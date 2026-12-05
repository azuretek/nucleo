import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACTIVATION_COMMAND_OPTIONS_ENV,
  ACTIVATION_CONTROL_SOCKET_ENV,
  releaseGatewayActivationListener,
} from "./activation-status-release.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

async function controlSocket(reply: boolean): Promise<{ socketPath: string; requests: string[] }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activation-release-"));
  const socketPath = path.join(dir, "control.sock");
  const requests: string[] = [];
  const server = net.createServer((socket) => {
    socket.on("data", (chunk) => {
      requests.push(String(chunk));
      if (reply) {
        socket.end("released\n");
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(socketPath, resolve);
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
    () => fs.rmSync(dir, { recursive: true, force: true }),
  );
  return { socketPath, requests };
}

describe("gateway activation listener release", () => {
  it("does nothing outside container activation", async () => {
    expect(await releaseGatewayActivationListener({})).toBe("absent");
  });

  it("asks the listener to free the port, waits for it, and asks only once", async () => {
    const { socketPath, requests } = await controlSocket(true);
    const env: NodeJS.ProcessEnv = {
      [ACTIVATION_CONTROL_SOCKET_ENV]: socketPath,
      [ACTIVATION_COMMAND_OPTIONS_ENV]: "[]",
    };
    expect(await releaseGatewayActivationListener(env)).toBe("released");
    expect(requests).toEqual(["release\n"]);
    expect(env).toEqual({});
    expect(await releaseGatewayActivationListener(env)).toBe("absent");
  });

  it("never holds startup for a listener that does not answer", async () => {
    const { socketPath } = await controlSocket(false);
    const started = Date.now();
    expect(
      await releaseGatewayActivationListener({ [ACTIVATION_CONTROL_SOCKET_ENV]: socketPath }, 100),
    ).toBe("unanswered");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("treats a listener that already exited as absent", async () => {
    const missing = path.join(os.tmpdir(), `activation-release-missing-${process.pid}.sock`);
    expect(
      await releaseGatewayActivationListener({ [ACTIVATION_CONTROL_SOCKET_ENV]: missing }),
    ).toBe("absent");
  });
});
