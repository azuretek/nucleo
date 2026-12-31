// @vitest-environment node
import { expect, it } from "vitest";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import {
  currentWorkIdentity,
  readCurrentWorkChange,
  readCurrentWorkChanges,
  reconcileCurrentWork,
} from "./current-work.ts";
import { sessionActivityListing } from "./session-activity-controller.test-support.ts";

const active: GatewaySessionRow = {
  key: "agent:work:release",
  agentId: "work",
  sessionId: "release-session",
  kind: "direct",
  updatedAt: 100,
  status: "running",
  hasActiveRun: true,
  activeRunIds: ["release-run"],
};

function listing(sessions: GatewaySessionRow[], overrides: Partial<SessionsListResult> = {}) {
  return sessionActivityListing(sessions, {
    ts: 100,
    totalCount: sessions.length,
    hasMore: false,
    ...overrides,
  });
}

function makeSession(name: string, fields: Partial<GatewaySessionRow> = {}): GatewaySessionRow {
  return { ...active, key: `agent:work:${name}`, sessionId: `${name}-session`, ...fields };
}

function snapshot(session: GatewaySessionRow, ancestorSessions: GatewaySessionRow[] = []) {
  return { agentId: session.agentId, session, ancestorSessions };
}

it("keeps a raw global per agent apart from a literal agent global", () => {
  const main = currentWorkIdentity({ key: "global", agentId: "main", sessionId: "a" });
  const work = currentWorkIdentity({ key: "global", agentId: "work", sessionId: "a" });
  const literal = currentWorkIdentity({ key: "agent:work:global", sessionId: "a" });
  expect(new Set([main, work, literal]).size).toBe(3);
  expect(currentWorkIdentity({ key: active.key, sessionId: "a" })).toBe(
    currentWorkIdentity({ key: active.key, agentId: "work", sessionId: "a" }),
  );
});

it("reads liveness changes and ignores patches that say nothing about running", () => {
  const { key, agentId, sessionId } = active;
  expect(readCurrentWorkChange({ key, agentId, sessionId, label: "Renamed" })).toBeNull();
  // Without a session generation, a change cannot be placed against a held row.
  expect(readCurrentWorkChange({ key, agentId, status: "done" })).toBeNull();
  const change = readCurrentWorkChange({
    ...active,
    runId: "release-run",
    status: "done",
    spawnedBy: "agent:work:parent",
  });
  expect(change).toMatchObject({
    key: active.key,
    runId: "release-run",
    status: "done",
    parentKeys: ["agent:work:parent"],
  });
  expect(change).not.toHaveProperty("snapshot");
});

it("flattens certified ancestors and shares the event's coverage with each of them", () => {
  const parent = makeSession("parent", { childSessions: [active.key] });
  const child = { ...active, parentSessionKey: parent.key, updatedAt: 200, snapshotAt: 200 };
  const changes = readCurrentWorkChanges(snapshot(child, [{ ...parent, updatedAt: 200 }]));
  expect(changes.map((change) => change.key)).toEqual([child.key, parent.key]);
  expect(changes[0]?.ancestorSnapshots).toHaveLength(2);
  expect(changes[1]?.ancestorSnapshots).toBe(changes[0]?.ancestorSnapshots);
});

it("retires a finished run and keeps a session that still has another", () => {
  const overlap = { ...active, activeRunIds: ["release-run", "overlap-run"] };
  const result = listing([overlap]);
  const { key, agentId, sessionId } = active;
  const finish = (runId: string) =>
    readCurrentWorkChange({ key, agentId, sessionId, runId, status: "done", updatedAt: 200 })!;
  const first = reconcileCurrentWork(result, [finish("release-run")], "event");
  expect(first.result.sessions.map((row) => row.activeRunIds)).toEqual([["overlap-run"]]);
  expect(first).toMatchObject({ requiresRefresh: false, canPublish: true });
  const both = reconcileCurrentWork(first.result, [finish("overlap-run")], "event");
  expect(both.result.sessions).toEqual([]);
  expect(both.result.totalCount).toBe(0);
});

it("admits a certified new active snapshot only while the window has room", () => {
  const started = makeSession("started", { updatedAt: 200, snapshotAt: 200 });
  const change = readCurrentWorkChanges(snapshot(started));
  const roomy = reconcileCurrentWork(listing([active]), change, "event");
  expect(roomy.result.sessions.map((row) => row.key)).toEqual([started.key, active.key]);
  expect(roomy.requiresRefresh).toBe(false);
  const full = reconcileCurrentWork(
    listing([active], { hasMore: true, totalCount: 2, limitApplied: 1 }),
    change,
    "event",
  );
  expect(full.result.sessions.map((row) => row.key)).toEqual([active.key]);
  expect(full.requiresRefresh).toBe(true);
});

it("never admits dock snapshots or cron runs into Now", () => {
  const dock = makeSession("dock", { isDock: true, updatedAt: 200, snapshotAt: 200 });
  const cron = makeSession("cron:nightly:run:1", { updatedAt: 200, snapshotAt: 200 });
  const next = reconcileCurrentWork(
    listing([active]),
    [...readCurrentWorkChanges(snapshot(dock)), ...readCurrentWorkChanges(snapshot(cron))],
    "event",
  );
  expect(next.result.sessions).toEqual([active]);
  expect(next.requiresRefresh).toBe(false);
});

it("asks for a refresh when a child settles under a held parent the event did not cover", () => {
  const parent = makeSession("parent", { hasActiveSubagentRun: true, childSessions: [active.key] });
  const child = { ...active, parentSessionKey: parent.key };
  const result = listing([child, parent]);
  const settledChild = {
    ...child,
    updatedAt: 200,
    snapshotAt: 200,
    hasActiveRun: false,
    activeRunIds: [],
    status: "done" as const,
  };
  const uncovered = reconcileCurrentWork(
    result,
    readCurrentWorkChanges(snapshot(settledChild)),
    "event",
  );
  expect(uncovered.result.sessions.map((row) => row.key)).toEqual([parent.key]);
  expect(uncovered.requiresRefresh).toBe(true);
  const covered = reconcileCurrentWork(
    result,
    readCurrentWorkChanges(
      snapshot(settledChild, [{ ...parent, updatedAt: 200, hasActiveSubagentRun: false }]),
    ),
    "event",
  );
  expect(covered.result.sessions.map((row) => row.key)).toEqual([parent.key]);
  expect(covered.requiresRefresh).toBe(false);
});
