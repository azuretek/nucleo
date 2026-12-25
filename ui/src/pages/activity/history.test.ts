// @vitest-environment node
import { expect, it } from "vitest";
import type { CronCompactJob, CronRunLogEntry, GatewaySessionRow } from "../../api/types.ts";
import {
  groupHistoryDays,
  historyRunBuckets,
  historySince,
  mergeHistory,
  runOutcome,
  runSource,
  runSummary,
  runTitle,
  sessionOutcome,
  type HistoryKind,
} from "./history.ts";

const now = Date.parse("2026-11-18T22:30:00");
const minute = 60_000;
const hour = 3_600_000;

const session = (key: string, offset: number, extra: Partial<GatewaySessionRow> = {}) =>
  ({
    key,
    kind: "direct",
    lastActivityAt: now - offset,
    updatedAt: now - offset,
    ...extra,
  }) as GatewaySessionRow;
const run = (jobId: string, offset: number, extra: Partial<CronRunLogEntry> = {}) =>
  ({
    jobId,
    ts: now - offset,
    action: "finished",
    runId: `cron:${jobId}:${now - offset}`,
    status: "ok",
    ...extra,
  }) as CronRunLogEntry;
const job = (extra: Partial<CronCompactJob>) =>
  ({ id: "job", name: "price-drops", enabled: true, ...extra }) as CronCompactJob;

const sessions = [session("agent:main:roof", 18 * minute), session("agent:main:forms", 31 * hour)];
const runs = [
  run("bill-watch", 2 * hour),
  run("price-drops", 16 * hour),
  run("dentist", 26 * hour),
];

function merged(kind: HistoryKind, options: Partial<Parameters<typeof mergeHistory>[0]> = {}) {
  return mergeHistory({
    kind,
    sessions,
    sessionsComplete: true,
    runs,
    runsComplete: true,
    ...options,
  }).map((item) => item.key);
}

it("merges conversations and background runs into one newest-first timeline", () => {
  expect(merged("all")).toEqual([
    "session:agent:main:roof",
    `run:bill-watch:cron:bill-watch:${now - 2 * hour}`,
    `run:price-drops:cron:price-drops:${now - 16 * hour}`,
    `run:dentist:cron:dentist:${now - 26 * hour}`,
    "session:agent:main:forms",
  ]);
});

it("orders equal times by key so a refresh never swaps them", () => {
  const tied = [session("agent:main:b", hour), session("agent:main:a", hour)];
  expect(merged("all", { sessions: tied, runs: [] })).toEqual([
    "session:agent:main:a",
    "session:agent:main:b",
  ]);
});

it("splits the timeline back into conversations or background runs", () => {
  expect(merged("conversations")).toEqual(["session:agent:main:roof", "session:agent:main:forms"]);
  expect(merged("runs")).toEqual([
    `run:bill-watch:cron:bill-watch:${now - 2 * hour}`,
    `run:price-drops:cron:price-drops:${now - 16 * hour}`,
    `run:dentist:cron:dentist:${now - 26 * hour}`,
  ]);
});

it("places a run by when it started, as the Gateway's time window does", () => {
  const long = run("backup", 10 * minute, { runAtMs: now - 20 * hour });
  expect(merged("all", { runs: [long, ...runs] })).toEqual([
    "session:agent:main:roof",
    `run:bill-watch:cron:bill-watch:${now - 2 * hour}`,
    `run:price-drops:cron:price-drops:${now - 16 * hour}`,
    `run:backup:cron:backup:${now - 10 * minute}`,
    `run:dentist:cron:dentist:${now - 26 * hour}`,
    "session:agent:main:forms",
  ]);
  expect(historySince("24h", now)).toBe(now - 24 * hour);
  expect(historySince("all", now)).toBeNull();
});

it("stops where an incomplete source may still hold older rows", () => {
  expect(merged("all", { runsComplete: false, runs: runs.slice(0, 2) })).toEqual([
    "session:agent:main:roof",
    `run:bill-watch:cron:bill-watch:${now - 2 * hour}`,
    `run:price-drops:cron:price-drops:${now - 16 * hour}`,
  ]);
  expect(merged("all", { sessionsComplete: false, sessions: sessions.slice(0, 1) })).toEqual([
    "session:agent:main:roof",
  ]);
  expect(merged("runs", { sessionsComplete: false })).toHaveLength(3);
});

it("holds back a run that started before the oldest run read, since older pages may outrank it", () => {
  // Pages come newest first by `ts`: a run not read yet ended before 16 hours ago, but it may
  // have started after the backup did.
  const long = run("backup", 10 * minute, { runAtMs: now - 20 * hour });
  expect(merged("runs", { runsComplete: false, runs: [long, ...runs.slice(0, 2)] })).toEqual([
    `run:bill-watch:cron:bill-watch:${now - 2 * hour}`,
    `run:price-drops:cron:price-drops:${now - 16 * hour}`,
  ]);
  expect(merged("runs", { runsComplete: true, runs: [long, ...runs.slice(0, 2)] })).toHaveLength(3);
});

it("groups the timeline by local day", () => {
  const days = groupHistoryDays(
    mergeHistory({
      kind: "all",
      sessions,
      sessionsComplete: true,
      runs,
      runsComplete: true,
    }),
  );
  expect(days.map((day) => [day.key, day.items.length])).toEqual([
    ["2026-11-18", 3],
    ["2026-11-17", 2],
  ]);
});

it.each([
  ["a finished conversation", {}, "done"],
  ["a conversation paused for review", { providerReview: { id: "review" } }, "needsYou"],
  ["a failed conversation", { status: "failed" }, "failed"],
  ["a timed out conversation", { status: "timeout" }, "failed"],
  ["a running conversation", { hasActiveRun: true, status: "running" }, null],
] as const)("maps %s to its outcome", (_name, extra, outcome) => {
  expect(
    sessionOutcome(session("agent:main:roof", 0, extra as Partial<GatewaySessionRow>), new Set()),
  ).toBe(outcome);
});

it("marks a conversation waiting on an approval or question as Needs you, even while it runs", () => {
  const row = session("agent:main:roof", 0, { hasActiveRun: true, status: "running" });
  expect(sessionOutcome(row, new Set(["agent:main:roof"]))).toBe("needsYou");
});

it.each([
  ["a completed run", {}, "done"],
  ["a run with progress", { result: { outcome: "progress", summary: "Halfway" } }, "done"],
  ["a failed run", { status: "error", error: "Sign-in rejected" }, "failed"],
  [
    "a run whose required delivery failed",
    { completionStatus: "failed", deliveryStatus: "not-delivered" },
    "failed",
  ],
  ["a blocked run", { result: { outcome: "blocked", summary: "Needs a code" } }, "needsYou"],
  [
    "a run that needs attention",
    { result: { outcome: "needs_attention", summary: "Price rose" } },
    "needsYou",
  ],
  ["a quiet check", { result: { outcome: "no_change" } }, "noChange"],
  ["a skipped run", { status: "skipped" }, "noChange"],
] as const)("maps %s to its outcome", (_name, extra, outcome) => {
  expect(runOutcome(run("job", 0, extra as Partial<CronRunLogEntry>))).toBe(outcome);
});

it("titles a run like Watching, else by its recorded job name, else by its job id", () => {
  const entry = run("job", 0, { jobName: "price-drops" });
  expect(
    runTitle(
      entry,
      job({ description: "Price drops on things you bought", displayName: "Price watch" }),
    ),
  ).toBe("Price drops on things you bought");
  expect(runTitle(entry, job({ displayName: "Price watch" }))).toBe("Price watch");
  expect(runTitle(entry, job({}))).toBe("price-drops");
  expect(runTitle(run("dentist", 0, { jobName: "Dentist reminder" }), undefined)).toBe(
    "Dentist reminder",
  );
  expect(runTitle(run("dentist", 0), undefined)).toBe("dentist");
});

it("names a run's source Watch, Scheduled, or Background run for an ended automation", () => {
  expect(runSource(job({ trigger: true }))).toBe("watch");
  expect(runSource(job({}))).toBe("scheduled");
  expect(runSource(undefined)).toBe("background");
});

it("summarizes a run in one line: its error, else its result, else its summary", () => {
  expect(runSummary(run("job", 0, { status: "error", error: "Sign-in\nrejected" }))).toBe(
    "Sign-in rejected",
  );
  expect(
    runSummary(
      run("job", 0, { result: { outcome: "done", summary: "**Sent** the brief" }, summary: "raw" }),
    ),
  ).toBe("Sent the brief");
  expect(runSummary(run("job", 0, { summary: "Checked 11 orders." }))).toBe("Checked 11 orders.");
  expect(runSummary(run("job", 0))).toBeUndefined();
});

it("counts listed runs into the pulse buckets by when they started", () => {
  const since = Date.parse("2026-11-18T00:00:00") - 2 * 24 * hour;
  const pulse = { since, until: since + 3 * 24 * hour, buckets: [0, 0, 0] };
  expect(
    historyRunBuckets(pulse, "7d", [
      { ts: since + hour },
      { ts: since + 25 * hour },
      { ts: since + 26 * hour },
      { ts: since - hour },
      { ts: since + 3 * 24 * hour },
      { ts: since + 49 * hour, runAtMs: since + 47 * hour },
      { ts: since + hour, runAtMs: since - 2 * hour },
    ]),
  ).toEqual([1, 3, 0]);
});
