import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultRuntime } from "../../runtime.js";

const callGatewayFromCli = vi.hoisted(() => vi.fn());
vi.mock("../gateway-rpc.js", async () => {
  const actual = await vi.importActual<typeof import("../gateway-rpc.js")>("../gateway-rpc.js");
  return { ...actual, callGatewayFromCli };
});
const { registerCronAddCommand } = await import("./register.cron-add.js");
const { registerCronEditCommand } = await import("./register.cron-edit.js");

async function run(args: readonly string[]) {
  const program = new Command().exitOverride();
  registerCronAddCommand(program);
  registerCronEditCommand(program);
  await program.parseAsync([...args], { from: "user" });
}
const add = ["add", "--name", "watcher", "--agent", "main", "--every", "1h", "--message", "check"];

beforeEach(() => {
  callGatewayFromCli.mockReset().mockResolvedValue({ ok: true });
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
});
afterEach(() => vi.restoreAllMocks());

it("edits the threshold and cooldown without naming a chat", async () => {
  await run(["edit", "job-1", "--failure-alert-after", "2", "--failure-alert-cooldown", "30m"]);
  expect(callGatewayFromCli).toHaveBeenCalledWith("cron.update", expect.anything(), {
    id: "job-1",
    patch: { failureAlert: { after: 2, cooldownMs: 1_800_000 } },
  });
});

it.each([
  [["--failure-alert-notifications-only"], { notificationsOnly: true }],
  [["--no-failure-alert-notifications-only"], { notificationsOnly: false }],
  [
    ["--failure-alert-after", "2", "--failure-alert-notifications-only"],
    { after: 2, notificationsOnly: true },
  ],
])("patches %j on edit", async (args, failureAlert) => {
  await run(["edit", "job-1", ...args]);
  expect(callGatewayFromCli).toHaveBeenCalledWith("cron.update", expect.anything(), {
    id: "job-1",
    patch: { failureAlert },
  });
});

it("refuses a chat destination for alerts sent only as notifications", async () => {
  await expect(
    run([
      "edit",
      "job-1",
      "--failure-alert-notifications-only",
      "--failure-alert-channel",
      "telegram",
    ]),
  ).rejects.toThrow("exit 1");
  expect(defaultRuntime.error).toHaveBeenCalledWith(
    expect.stringContaining("--failure-alert-notifications-only"),
  );
  expect(callGatewayFromCli).not.toHaveBeenCalled();
});

it("sets the threshold, cooldown and notifications-only policy on add", async () => {
  await run([
    ...add,
    "--failure-alert-after",
    "2",
    "--failure-alert-cooldown",
    "30m",
    "--failure-alert-notifications-only",
  ]);
  expect(callGatewayFromCli).toHaveBeenCalledWith(
    "cron.add",
    expect.anything(),
    expect.objectContaining({
      failureAlert: { after: 2, cooldownMs: 1_800_000, notificationsOnly: true },
    }),
  );
  callGatewayFromCli.mockClear();
  await run(add);
  expect(callGatewayFromCli.mock.calls[0]?.[2]).not.toHaveProperty("failureAlert");
});
