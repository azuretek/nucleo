import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());
const runIMessageCliJsonCommandMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({ spawn: spawnMock }));

// mock-isolation: the recovery command is observed, never run.
vi.mock("./cli-output.js", () => ({ runIMessageCliJsonCommand: runIMessageCliJsonCommandMock }));

class MockStream extends EventEmitter {
  errored: Error | null = null;
}
class MockChild extends EventEmitter {
  stdout = new MockStream();
  stderr = new MockStream();
  stdin = Object.assign(new MockStream(), {
    write: (_line: string, cb?: (err?: Error | null) => void) => {
      cb?.(null);
      return true;
    },
    end: () => {},
  });
  killed = false;
  kill = vi.fn(() => {
    this.killed = true;
    return true;
  });
}

const STALL = { code: -32603, message: "Timed out waiting for response to 'typing'" };
let child: MockChild;

beforeEach(() => {
  child = new MockChild();
  spawnMock.mockReset().mockReturnValue(child);
  runIMessageCliJsonCommandMock.mockReset().mockResolvedValue({ status: "launched" });
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("VITEST", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function stalledRequest(manageBridge: boolean | undefined) {
  const { IMessageRpcClient } = await import("./client.js");
  const runtimeError = vi.fn();
  const client = new IMessageRpcClient({
    cliPath: "/tmp/imsg-managed-elsewhere",
    ...(manageBridge === undefined ? {} : { manageBridge }),
    runtime: { error: runtimeError, exit: vi.fn(), log: vi.fn() },
  });
  await client.start();
  const pending = client.request("send", {}, { timeoutMs: 0 });
  pending.catch(() => {});
  child.stdout.emit(
    "data",
    Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: 1, error: STALL })}\n`),
  );
  const error = await pending.catch((cause: unknown) => cause);
  child.emit("close", 0, null);
  await client.stop();
  return { error, runtimeError };
}

describe("bridge managed elsewhere", () => {
  it("never relaunches Messages on a bridge stall when another program manages the bridge", async () => {
    const { error, runtimeError } = await stalledRequest(false);
    expect(runIMessageCliJsonCommandMock).not.toHaveBeenCalled();
    expect(runtimeError).not.toHaveBeenCalled();
    expect(error).toHaveProperty("message", expect.stringContaining("managed outside OpenClaw"));
    expect(error).toHaveProperty("message", expect.not.stringContaining("Run `imsg launch`"));
  });

  it("still relaunches the bridge by default", async () => {
    await stalledRequest(undefined);
    expect(runIMessageCliJsonCommandMock).toHaveBeenCalledWith(
      expect.objectContaining({ args: ["launch"] }),
    );
  });
});
