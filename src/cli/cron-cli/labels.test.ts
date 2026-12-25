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
const methods = () => callGatewayFromCli.mock.calls.map(([method]) => method);

beforeEach(() => {
  callGatewayFromCli.mockReset().mockResolvedValue({ ok: true });
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it("sends repeated --label options as the labels map on add", async () => {
  await run([...add, "--label", "team=ops", "--label", "query=a=b", "--label", "note="]);
  expect(callGatewayFromCli).toHaveBeenCalledWith(
    "cron.add",
    expect.anything(),
    expect.objectContaining({ labels: { team: "ops", query: "a=b", note: "" } }),
  );
});

it.each([
  [
    ["--label", "team=platform", "--label", "tier=two"],
    { labels: { team: "platform", tier: "two" } },
  ],
  [["--clear-labels"], { labels: null }],
])("patches %j on edit", async (args, patch) => {
  await run(["edit", "job-1", ...args]);
  expect(callGatewayFromCli).toHaveBeenCalledWith("cron.update", expect.anything(), {
    id: "job-1",
    patch,
  });
});

it.each([
  [[...add, "--label", "team"], "--label must be key=value"],
  [["edit", "job-1", "--label", "=ops"], "--label must be key=value"],
  [["edit", "job-1", "--label", "team=ops", "--clear-labels"], "Use --label or --clear-labels"],
])("rejects %j before Gateway access", async (args, message) => {
  await expect(run(args)).rejects.toMatchObject({ name: "ExitError", code: 1 });
  expect(defaultRuntime.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(message));
  expect(methods()).toEqual([]);
});

it("shows labels in the automation detail", () => {
  const logs: string[] = [];
  const job: CronJob = {
    id: "job-1",
    name: "fixture",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "main",
    wakeMode: "next-heartbeat",
    payload: { kind: "systemEvent", text: "hello" },
    labels: { team: "ops", "tier.level": "two" },
    state: {},
  };
  printCronShow(job, { log: (line) => logs.push(String(line)), error: () => {}, exit: () => {} });
  expect(logs).toContain("labels: team=ops, tier.level=two");
});
