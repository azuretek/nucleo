import { beforeEach, expect, it, vi } from "vitest";

vi.mock("../../state/account-usage.js", () => ({ readAccountUsage: vi.fn(async () => []) }));

import { readAccountUsage } from "../../state/account-usage.js";
import { gatewayConnect, gatewayProfile } from "../server/client-fixtures.test-support.js";
import type { GatewayClient } from "./types.js";
import { invokeUsage, usageReply } from "./usage.test-support.js";

const read = vi.mocked(readAccountUsage);
const dates = { startDate: "2026-02-01", endDate: "2026-02-01" };
const startMs = Date.UTC(2026, 1, 1);
const endMs = Date.UTC(2026, 1, 2) - 1;

function operator(profileId: string | undefined, scopes = ["operator.read"]): GatewayClient {
  return {
    connect: gatewayConnect(scopes),
    ...(profileId ? { authenticatedUserProfile: gatewayProfile(profileId) } : {}),
    internal: { authenticatedOperator: true },
  } as unknown as GatewayClient;
}
const admin = operator("owner", ["operator.admin", "operator.read"]);

async function call(params: Record<string, unknown>, client: GatewayClient) {
  return usageReply(await invokeUsage("usage.accounts", params, {}, { client }));
}
const forbidden = [false, undefined, expect.objectContaining({ code: "FORBIDDEN" })];

beforeEach(() => {
  vi.clearAllMocks();
});

it("reads only the caller's own profile for a reader", async () => {
  const row = { profileId: "alice", provider: "anthropic", runs: 1, pricedRuns: 1 };
  read.mockResolvedValueOnce([row] as never);
  expect(await call(dates, operator("alice"))).toEqual([
    true,
    { startMs, endMs, accounts: [row] },
    undefined,
  ]);
  expect(read).toHaveBeenCalledExactlyOnceWith({ startMs, endMs, profileId: "alice" });
});

it.each([
  ["another person", { profileId: "bob" }],
  ["the unattributed bucket", { profileId: null }],
])("refuses a reader asking for %s before reading the ledger", async (_label, filter) => {
  expect(await call({ ...dates, ...filter }, operator("alice"))).toEqual(forbidden);
  expect(read).not.toHaveBeenCalled();
});

it("refuses a reader with no profile rather than answering for everyone", async () => {
  expect(await call(dates, operator(undefined))).toEqual(forbidden);
  expect(read).not.toHaveBeenCalled();
});

it.each([
  ["everyone", {}, {}],
  ["one person", { profileId: "bob" }, { profileId: "bob" }],
  ["the unattributed bucket", { profileId: null }, { profileId: null }],
])("lets an admin read %s", async (_label, filter, query) => {
  expect(await call({ ...dates, ...filter }, admin)).toMatchObject([
    true,
    { startMs, endMs, accounts: [] },
    undefined,
  ]);
  expect(read).toHaveBeenCalledExactlyOnceWith({ startMs, endMs, ...query });
});

it("rejects a malformed request before reading the ledger", async () => {
  expect(await call({ ...dates, profileId: 7 }, admin)).toEqual([
    false,
    undefined,
    expect.objectContaining({ code: "INVALID_REQUEST" }),
  ]);
  expect(read).not.toHaveBeenCalled();
});
