// @vitest-environment node
import { expect, it } from "vitest";
import type { CronCompactJob, GatewaySessionRow } from "../../api/types.ts";
import { buildJustFinished, buildNowEntries, runningAutomations } from "./now.ts";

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

const job = (id: string, overrides: Partial<CronCompactJob> = {}): CronCompactJob =>
  ({
    id,
    name: id,
    enabled: true,
    updatedAtMs: 0,
    scheduleKind: "every",
    nextRunAt: null,
    nextRunAtMs: null,
    lastRunAt: null,
    lastRunAtMs: null,
    lastRunStatus: null,
    lastRunError: null,
    ...overrides,
  }) as CronCompactJob;
const minute = 60_000;

it("lists automations with a run in progress, newest first, since their run sessions are not listed", () => {
  const jobs = [
    job("idle"),
    job("backup", { runningAtMs: at - 10 * minute }),
    job("brief", { runningAtMs: at - minute }),
  ];
  expect(runningAutomations(jobs).map((entry) => entry.id)).toEqual(["brief", "backup"]);
});

it("lists what finished in the last half hour, newest first and bounded, from data already held", () => {
  const roster = [
    row("agent:main:forms", { hasActiveRun: false, status: "done", updatedAt: at - 5 * minute }),
    row("agent:main:roof", { hasActiveRun: false, status: "failed", updatedAt: at - 12 * minute }),
    row("agent:main:old", { hasActiveRun: false, status: "done", updatedAt: at - 45 * minute }),
    row("agent:main:busy", { updatedAt: at - minute }),
    row("agent:main:idle", { hasActiveRun: false, status: undefined, updatedAt: at - minute }),
    row("agent:main:subagent:receipts", {
      hasActiveRun: false,
      status: "done",
      spawnedBy: "agent:main:forms",
      updatedAt: at - 2 * minute,
    }),
    row("agent:main:cron:backup:run:1", { hasActiveRun: false, status: "done", updatedAt: at }),
  ];
  const automations = [
    job("brief", { lastRunAtMs: at - 9 * minute, lastDurationMs: minute, lastRunStatus: "ok" }),
    job("bills", { lastRunAtMs: at - 20 * minute, lastRunStatus: "error" }),
    job("backup", { lastRunAtMs: at - 2 * minute, runningAtMs: at - minute }),
    job("weekly", { lastRunAtMs: at - 3 * 60 * minute, lastRunStatus: "ok" }),
  ];
  const finished = buildJustFinished(roster, automations, at);
  expect(
    finished.map((item) =>
      item.kind === "session" ? [item.row.key, item.failed] : [item.job.id, item.failed],
    ),
  ).toEqual([
    ["agent:main:forms", false],
    ["brief", false],
    ["agent:main:roof", true],
    ["bills", true],
  ]);
  expect(finished[1]?.atMs).toBe(at - 8 * minute);
  const many = Array.from({ length: 8 }, (_, index) =>
    row(`agent:main:done-${index}`, {
      hasActiveRun: false,
      status: "done",
      updatedAt: at - index * minute,
    }),
  );
  expect(buildJustFinished(many, [], at)).toHaveLength(5);
});
