import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultRuntime } from "../../runtime.js";

const callGatewayFromCli = vi.hoisted(() => vi.fn());
vi.mock("../gateway-rpc.js", async () => {
  const actual = await vi.importActual<typeof import("../gateway-rpc.js")>("../gateway-rpc.js");
  return { ...actual, callGatewayFromCli };
});
const { registerCronSimpleCommands } = await import("./register.cron-simple.js");

async function run(args: readonly string[]) {
  const program = new Command().exitOverride();
  registerCronSimpleCommands(program);
  await program.parseAsync([...args], { from: "user" });
}

beforeEach(() => {
  callGatewayFromCli.mockReset().mockResolvedValue({
    agentId: "main",
    sessionKey: "agent:main:dashboard:automation-result-1",
    created: true,
  });
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it("opens one run as a conversation and prints where it is", async () => {
  await run(["runs", "open-conversation", "job-1", "run-9"]);
  expect(callGatewayFromCli).toHaveBeenCalledWith("cron.runs.openConversation", expect.anything(), {
    id: "job-1",
    runId: "run-9",
  });
  expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({ sessionKey: "agent:main:dashboard:automation-result-1" }),
  );
});

it("still lists a job's runs", async () => {
  await run(["runs", "job-1"]);
  expect(callGatewayFromCli).toHaveBeenCalledWith(
    "cron.runs",
    expect.anything(),
    expect.objectContaining({ id: "job-1" }),
  );
});
