// @vitest-environment node
import { expect, it } from "vitest";
import type { GatewaySessionRow } from "../../api/types.ts";
import { buildNowEntries } from "./now.ts";

const at = 1_800_000_000_000;
const row = (key: string, overrides: Partial<GatewaySessionRow> = {}): GatewaySessionRow =>
  ({
    key,
    agentId: "main",
    kind: "direct",
    sessionId: `id-${key}`,
    updatedAt: at,
    hasActiveRun: true,
    status: "running",
    ...overrides,
  }) as GatewaySessionRow;

it("nests running subagents under the session that started them", () => {
  const parent = row("agent:main:taxes");
  const helper = row("agent:main:subagent:receipts", { spawnedBy: "agent:main:taxes" });
  const entries = buildNowEntries([helper, parent]);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    sessionKey: "agent:main:taxes",
    state: "running",
    children: [{ kind: "subagent", row: helper }],
  });
});

it("never shows a parent as finished while its subagent still works (openclaw/openclaw#232188)", () => {
  const helper = row("agent:main:subagent:receipts", { spawnedBy: "agent:main:taxes" });
  const finishedParent = row("agent:main:taxes", { hasActiveRun: false, status: "done" });
  // The active list no longer carries the parent; the roster still knows its last state.
  expect(buildNowEntries([helper], [finishedParent])).toEqual([
    expect.objectContaining({
      sessionKey: "agent:main:taxes",
      row: finishedParent,
      state: "waiting-children",
      children: [{ kind: "subagent", row: helper }],
    }),
  ]);
  expect(buildNowEntries([helper])).toEqual([
    expect.objectContaining({ sessionKey: "agent:main:taxes", state: "waiting-children" }),
  ]);
});

it("keeps a session with a running background command in Now (openclaw/openclaw#232523)", () => {
  const exporting = row("agent:main:ledger", {
    hasActiveRun: false,
    status: "done",
    backgroundProcessCount: 2,
  });
  const running = row("agent:main:printer", { backgroundProcessCount: 1 });
  const entries = buildNowEntries([running], [exporting, running]);
  expect(entries.map((entry) => [entry.sessionKey, entry.state, entry.children])).toEqual([
    ["agent:main:printer", "running", [{ kind: "background", count: 1 }]],
    ["agent:main:ledger", "waiting-background", [{ kind: "background", count: 2 }]],
  ]);
});

it("lists queued sessions and ignores idle roster rows", () => {
  const queued = row("agent:main:brief", { status: "queued" });
  const idle = row("agent:main:camping", { hasActiveRun: false, status: "done" });
  expect(buildNowEntries([queued], [idle]).map((entry) => [entry.sessionKey, entry.state])).toEqual(
    [["agent:main:brief", "queued"]],
  );
});
