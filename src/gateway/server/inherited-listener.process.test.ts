import { type ChildProcess, spawn } from "node:child_process";
import { get } from "node:http";
import { connect, createServer, type Server } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "../../infra/runtime-worker-url.js";
import { sleep } from "../../utils.js";
import { GATEWAY_LISTEN_FD_ENV, type InheritedListenerHold } from "./inherited-listener.js";

const childEntrypoint = resolveRuntimeWorkerArgv(
  resolveRuntimeWorkerUrl({
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "inherited-listener.child.test-support",
    distWorkerPath: "gateway/server/inherited-listener.child.test-support.js",
  }),
);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const children = new Set<ChildProcess>();
const supervisors = new Set<Server>();

type ChildMessage = { kind: string; generation?: number; message?: string };

afterEach(async () => {
  for (const child of children) {
    child.kill("SIGKILL");
  }
  children.clear();
  await Promise.all(Array.from(supervisors, (server) => closeServer(server)));
  supervisors.clear();
});

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

// The supervisor's side: one listening socket, created once and handed to each gateway.
async function openSupervisorSocket(
  host = "127.0.0.1",
): Promise<{ server: Server; fd: number; port: number }> {
  const server = createServer();
  supervisors.add(server);
  await new Promise<void>((resolve) => {
    server.listen(0, host, () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("supervisor socket has no TCP address");
  }
  // Test-only: a supervisor holds the raw descriptor; Node exposes it on the listening handle.
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Node has no public accessor for a listening socket's descriptor.
  const fd = (server as unknown as { _handle: { fd: number } })._handle.fd;
  return { server, fd, port: address.port };
}

// Closing the supervisor's copy leaves the children's inherited copies as the only owners.
async function releaseSupervisorCopy(server: Server): Promise<void> {
  supervisors.delete(server);
  await closeServer(server);
}

function startGateway(params: {
  name: string;
  fd: number;
  port: number;
  stateDir: string;
  hold?: InheritedListenerHold;
  /** The configured bind host the gateway serves; loopback unless a test names another. */
  bindHost?: string;
}): {
  child: ChildProcess;
  next: (kind: string) => Promise<ChildMessage>;
  output: () => string;
} {
  let output = "";
  const argv = params.hold ? [...childEntrypoint, JSON.stringify(params.hold)] : childEntrypoint;
  const child = spawn(process.execPath, argv, {
    stdio: ["ignore", "pipe", "pipe", params.fd, "ipc"],
    env: {
      ...process.env,
      OPENCLAW_STATE_DIR: params.stateDir,
      OPENCLAW_GATEWAY_PORT: String(params.port),
      OPENCLAW_TEST_LISTENER_NAME: params.name,
      OPENCLAW_TEST_LISTENER_BIND_HOST: params.bindHost ?? "127.0.0.1",
      [GATEWAY_LISTEN_FD_ENV]: "3",
    },
  });
  children.add(child);
  child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const received: ChildMessage[] = [];
  const waiters: Array<() => void> = [];
  child.on("message", (message: ChildMessage) => {
    received.push(message);
    for (const wake of waiters.splice(0)) {
      wake();
    }
  });
  const next = async (kind: string): Promise<ChildMessage> => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const index = received.findIndex((message) => message.kind === kind);
      if (index >= 0) {
        return received.splice(index, 1)[0]!;
      }
      const failed = received.find((message) => message.kind === "failed");
      if (failed || child.exitCode !== null || Date.now() > deadline) {
        throw new Error(
          `gateway ${params.name} sent no ${kind}: ${JSON.stringify(received)}\n${output}`,
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 250);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
  return { child, next, output: () => output };
}

function request(port: number): Promise<string> {
  return new Promise((resolve) => {
    const req = get({ host: "127.0.0.1", port, path: "/", agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolve(body));
    });
    req.on("error", (error: NodeJS.ErrnoException) => resolve(`error:${error.code}`));
  });
}

// A raw client that sends nothing, so only the holder can end it; resolves with how long it lived.
function connectAndTimeClose(port: number): {
  connected: Promise<void>;
  closedAfterMs: Promise<number>;
} {
  const startedAt = Date.now();
  const socket = connect({ host: "127.0.0.1", port });
  socket.on("error", () => undefined);
  return {
    connected: new Promise<void>((resolve) => {
      socket.once("connect", () => resolve());
    }),
    closedAfterMs: new Promise<number>((resolve) => {
      socket.once("close", () => resolve(Date.now() - startedAt));
    }),
  };
}

describe.skipIf(process.platform === "win32")("gateway on an inherited listening socket", () => {
  it("serves the inherited socket and keeps it open across an in-process restart", async () => {
    const supervisor = await openSupervisorSocket();
    const gateway = startGateway({
      name: "a",
      fd: supervisor.fd,
      port: supervisor.port,
      stateDir: path.join(tempDirs.make("openclaw-inherited-listener-"), "state"),
    });
    await gateway.next("serving");
    await releaseSupervisorCopy(supervisor.server);

    await expect(request(supervisor.port)).resolves.toBe("a:1");

    gateway.child.send({ kind: "restart", gapMs: 750 });
    await gateway.next("gap");
    // Made while no server generation is attached: accepted by the kernel and answered by
    // the next generation instead of refused.
    const duringGap = request(supervisor.port);
    await expect(gateway.next("serving")).resolves.toMatchObject({ generation: 2 });
    await expect(duringGap).resolves.toBe("a:2");
    await expect(request(supervisor.port)).resolves.toBe("a:2");
  });

  it("closes connections beyond the hold between generations instead of holding them unbounded", async () => {
    const supervisor = await openSupervisorSocket();
    const gateway = startGateway({
      name: "a",
      fd: supervisor.fd,
      port: supervisor.port,
      stateDir: path.join(tempDirs.make("openclaw-inherited-listener-"), "state"),
      hold: { maxConnections: 1, timeoutMs: 1_000 },
    });
    await gateway.next("serving");
    await releaseSupervisorCopy(supervisor.server);

    gateway.child.send({ kind: "restart", gapMs: 3_000 });
    await gateway.next("gap");
    const held = connectAndTimeClose(supervisor.port);
    await expect(held.connected).resolves.toBeUndefined();
    // The holder accepts the first connection before the second one arrives.
    await sleep(200);
    const overflow = connectAndTimeClose(supervisor.port);

    // Beyond the count the connection is closed at once; within it, once the hold times out.
    // Both close before the next generation serves.
    const [overflowMs, heldMs] = await Promise.all([overflow.closedAfterMs, held.closedAfterMs]);
    expect(overflowMs).toBeLessThan(800);
    expect(heldMs).toBeGreaterThanOrEqual(900);
    expect(heldMs).toBeLessThan(2_500);
    await expect(gateway.next("serving")).resolves.toMatchObject({ generation: 2 });
    await expect(request(supervisor.port)).resolves.toBe("a:2");
  });

  it("still refuses a second gateway on the same state", async () => {
    const supervisor = await openSupervisorSocket();
    const stateDir = path.join(tempDirs.make("openclaw-inherited-listener-"), "state");
    const first = startGateway({ name: "a", fd: supervisor.fd, port: supervisor.port, stateDir });
    await first.next("serving");

    // The bind no longer refuses it, since both inherit the same socket; state ownership does.
    const second = startGateway({ name: "b", fd: supervisor.fd, port: supervisor.port, stateDir });
    await expect(second.next("refused")).resolves.toMatchObject({
      message: expect.stringContaining("GatewayLockError"),
    });
    await releaseSupervisorCopy(supervisor.server);
    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(request(supervisor.port)).resolves.toBe("a:1");
    }
  });

  it("refuses an inherited socket that listens on another port than the configured one", async () => {
    const supervisor = await openSupervisorSocket();
    const gateway = startGateway({
      name: "a",
      fd: supervisor.fd,
      port: supervisor.port + 1,
      stateDir: path.join(tempDirs.make("openclaw-inherited-listener-"), "state"),
    });
    await expect(gateway.next("failed")).resolves.toMatchObject({
      message: expect.stringContaining(
        `listens on port ${supervisor.port}, not the configured port ${supervisor.port + 1}`,
      ),
    });
  });

  it("refuses an inherited socket that listens on another address than the configured loopback host", async () => {
    // A port-only supervisor socket listens on every interface, while the configured bind is
    // loopback: every exposure check reads the configured host, so serving it would skip them.
    const supervisor = await openSupervisorSocket("0.0.0.0");
    const gateway = startGateway({
      name: "a",
      fd: supervisor.fd,
      port: supervisor.port,
      stateDir: path.join(tempDirs.make("openclaw-inherited-listener-"), "state"),
    });
    await expect(gateway.next("failed")).resolves.toMatchObject({
      message: expect.stringContaining("listens on 0.0.0.0, not the configured host 127.0.0.1"),
    });
  });

  it("serves an inherited socket on every interface when the configured host is every interface", async () => {
    const supervisor = await openSupervisorSocket("0.0.0.0");
    const gateway = startGateway({
      name: "a",
      fd: supervisor.fd,
      port: supervisor.port,
      stateDir: path.join(tempDirs.make("openclaw-inherited-listener-"), "state"),
      bindHost: "0.0.0.0",
    });
    await gateway.next("serving");
    await releaseSupervisorCopy(supervisor.server);
    await expect(request(supervisor.port)).resolves.toBe("a:1");
  });
});
