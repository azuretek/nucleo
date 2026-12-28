import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultRuntime } from "../../runtime.js";

const callGatewayFromCli = vi.hoisted(() => vi.fn());
vi.mock("../gateway-rpc.js", async () => {
  const actual = await vi.importActual<typeof import("../gateway-rpc.js")>("../gateway-rpc.js");
  return { ...actual, callGatewayFromCli };
});
const { registerCronItemsCommands } = await import("./register.cron-items.js");

const logs: string[] = [];

async function run(args: readonly string[]) {
  const program = new Command().exitOverride();
  registerCronItemsCommands(program);
  await program.parseAsync([...args], { from: "user" });
}

beforeEach(() => {
  logs.length = 0;
  callGatewayFromCli.mockReset();
  vi.spyOn(defaultRuntime, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.join(" "));
  });
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it("lists a result conversation's item links with their absolute URLs", async () => {
  callGatewayFromCli.mockResolvedValue({
    items: [
      {
        ref: "AAAAAAAAAAAAAAAAAAAAAA",
        key: "milk",
        title: "Buy oat milk",
        line: "- Oat milk",
        url: "https://gateway.example.test/chat?item=AAAAAAAAAAAAAAAAAAAAAA",
      },
      { ref: "BBBBBBBBBBBBBBBBBBBBBB", key: "bread", title: "Buy bread", line: "- Bread" },
    ],
  });
  await run(["items", "agent:main:dashboard:automation-result-1"]);
  expect(callGatewayFromCli).toHaveBeenCalledWith("cron.items.list", expect.anything(), {
    sessionKey: "agent:main:dashboard:automation-result-1",
  });
  expect(logs).toEqual([
    "Buy oat milk\thttps://gateway.example.test/chat?item=AAAAAAAAAAAAAAAAAAAAAA",
    "Buy bread\tBBBBBBBBBBBBBBBBBBBBBB",
  ]);
});

it("opens an item's conversation and says whether it was new", async () => {
  callGatewayFromCli.mockResolvedValueOnce({
    agentId: "main",
    sessionKey: "agent:main:dashboard:item-1",
    created: true,
  });
  await run(["open-item", "AAAAAAAAAAAAAAAAAAAAAA"]);
  callGatewayFromCli.mockResolvedValueOnce({
    agentId: "main",
    sessionKey: "agent:main:dashboard:item-1",
    created: false,
  });
  await run(["open-item", "AAAAAAAAAAAAAAAAAAAAAA"]);
  expect(callGatewayFromCli).toHaveBeenCalledWith("cron.items.open", expect.anything(), {
    ref: "AAAAAAAAAAAAAAAAAAAAAA",
  });
  expect(logs).toEqual([
    "Opened agent:main:dashboard:item-1",
    "Reopened agent:main:dashboard:item-1",
  ]);
});
