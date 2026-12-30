// Guards bridge recovery for configs without manageBridge: a stall relaunches the
// bridge with imsg launch and reports upstream's guidance, as in the pinned release.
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
const UPSTREAM_GUIDANCE =
  "The imsg private API bridge stopped responding. Run `imsg launch` to re-inject the dylib, " +
  "then `openclaw channels status --probe` to refresh capability detection.";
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

describe("bridge stall without manageBridge", () => {
  it("relaunches the bridge and reports upstream's guidance", async () => {
    const { IMessageRpcClient } = await import("./client.js");
    const client = new IMessageRpcClient({
      cliPath: "/tmp/imsg-parity-guard",
      runtime: { error: vi.fn(), exit: vi.fn(), log: vi.fn() },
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

    expect(runIMessageCliJsonCommandMock).toHaveBeenCalledWith(
      expect.objectContaining({ args: ["launch"] }),
    );
    expect(error).toHaveProperty(
      "message",
      `${STALL.message}: code=${STALL.code} ${UPSTREAM_GUIDANCE}`,
    );
  });
});
