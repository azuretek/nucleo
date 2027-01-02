import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CronJob } from "../../cron/types.js";
import { defaultRuntime } from "../../runtime.js";

const callGatewayFromCli = vi.hoisted(() => vi.fn());
vi.mock("../gateway-rpc.js", async () => {
  const actual = await vi.importActual<typeof import("../gateway-rpc.js")>("../gateway-rpc.js");
  return { ...actual, callGatewayFromCli };
});
const { registerCronAddCommand } = await import("./register.cron-add.js");
const { registerCronEditCommand } = await import("./register.cron-edit.js");
const { printCronShow } = await import("./shared.js");

async function run(args: readonly string[]) {
  const program = new Command().exitOverride();
  registerCronAddCommand(program);
  registerCronEditCommand(program);
  await program.parseAsync([...args], { from: "user" });
}
const add = ["add", "--name", "fixture", "--agent", "main", "--every", "1m", "--message", "hello"];
const errors: string[] = [];

beforeEach(() => {
  errors.length = 0;
  callGatewayFromCli.mockReset().mockResolvedValue({ ok: true });
  vi.spyOn(defaultRuntime, "error").mockImplementation((line) => {
    errors.push(String(line));
  });
  vi.spyOn(defaultRuntime, "exit").mockImplementation(() => {
    throw new Error("exit");
  });
});
afterEach(() => vi.restoreAllMocks());

it("sends each --allow-message-target with a silent add", async () => {
  await run([
    ...add,
    "--no-deliver",
    "--allow-message-target",
    "Telegram:123",
    "--allow-message-target",
    "discord@work:channel:456",
  ]);
  expect(callGatewayFromCli).toHaveBeenCalledWith(
    "cron.add",
    expect.anything(),
    expect.objectContaining({
      delivery: expect.objectContaining({
        mode: "none",
        allowMessageTargets: [
          { channel: "telegram", to: "123" },
          { channel: "discord", to: "channel:456", accountId: "work" },
        ],
      }),
    }),
  );
  callGatewayFromCli.mockClear();
  await run([...add, "--no-deliver"]);
  expect(callGatewayFromCli.mock.calls[0]?.[2]?.delivery).not.toHaveProperty("allowMessageTargets");
});

it.each([
  [["--allow-message-target", "telegram:123"], [{ channel: "telegram", to: "123" }]],
  [["--clear-allow-message-targets"], null],
])("patches %j on edit without touching the delivery mode", async (args, allowMessageTargets) => {
  await run(["edit", "job-1", ...args]);
  expect(callGatewayFromCli).toHaveBeenCalledWith("cron.update", expect.anything(), {
    id: "job-1",
    patch: { delivery: { allowMessageTargets } },
  });
});

it.each([
  [["edit", "job-1", "--allow-message-target", "telegram"]],
  [["edit", "job-1", "--allow-message-target", "telegram@:123"]],
  [["edit", "job-1", "--allow-message-target", "telegram:1", "--clear-allow-message-targets"]],
])("rejects %j before calling the gateway", async (args) => {
  await expect(run(args)).rejects.toThrow();
  expect(callGatewayFromCli).not.toHaveBeenCalled();
});

it("shows the allowed destinations in the automation detail", () => {
  const logs: string[] = [];
  const job: CronJob = {
    id: "job-1",
    name: "fixture",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "hello" },
    delivery: {
      mode: "none",
      allowMessageTargets: [
        { channel: "telegram", to: "123" },
        { channel: "discord", to: "channel:456", accountId: "work" },
      ],
    },
    state: {},
  };
  printCronShow(job, { log: (line) => logs.push(String(line)), error: () => {}, exit: () => {} });
  expect(logs).toContain("allowed message targets: telegram:123, discord@work:channel:456");
});
