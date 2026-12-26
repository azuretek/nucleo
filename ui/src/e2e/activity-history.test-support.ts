import type { Page } from "playwright";
import { createCronExecutionId } from "../../../src/cron/run-id.js";
import { createCronScheduledRunId } from "../../../src/cron/store/run-request-id.js";
import type { CronJob, CronRunLogEntry } from "../api/types.ts";
import { activityPulseBoundaries } from "../pages/activity/activity-pulse-window.ts";
import type { MockGatewayWindow } from "../test-helpers/control-ui-e2e-contract.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { compactCronJobFixture } from "../test-helpers/cron.ts";
import { chatSessionListResponse } from "./chat-flow.test-support.ts";
import { cronJob, cronList, cronSidebarFeatureMethods } from "./cron-fixtures.test-support.ts";

export const historyNow = Date.parse("2026-11-18T22:30:00Z");
const minute = 60_000;
const hour = 3_600_000;
const at = (offset: number) => historyNow - offset;

export const historyKeys = {
  roof: "agent:main:roof-repair",
  camping: "agent:main:camping-trip",
  forms: "agent:main:school-forms",
  taxes: "agent:main:quarterly-taxes",
} as const;

const recap = (text: string, updatedAt: number) => ({
  state: "current" as const,
  canEnsure: false,
  text,
  updatedAt,
});

const conversation = (key: string, label: string, offset: number, text: string, extra = {}) => ({
  key,
  kind: "direct" as const,
  label,
  agentId: "main",
  sessionId: key.replace("agent:main:", "session-"),
  updatedAt: at(offset),
  lastActivityAt: at(offset),
  createdAt: at(offset + hour),
  activitySummary: recap(text, at(offset)),
  ...extra,
});

export const historySessions = [
  conversation(
    historyKeys.roof,
    "Roof repair",
    18 * minute,
    "Compared two quotes; drafted a request for a revised quote. Waiting on your approval to send.",
  ),
  conversation(
    historyKeys.camping,
    "Plan the camping trip",
    24 * hour + 50 * minute,
    "Found three campsites with openings; asked which weekend works.",
  ),
  conversation(
    historyKeys.forms,
    "School forms",
    31 * hour + 25 * minute,
    "Filled and printed the field-trip form; confirmed the page came out.",
  ),
];

export const historyRunningSession = conversation(
  historyKeys.taxes,
  "Quarterly taxes prep",
  4 * minute,
  "Matching transactions against receipts.",
  { hasActiveRun: true, status: "running", activeRunIds: ["run-taxes"] },
);

const daily = { kind: "cron", expr: "30 7 * * *" } as const;
export const historyJobs: CronJob[] = [
  cronJob("bill-watch", "bill-watch", {
    displayName: "Bill watch",
    description: "The electric bill going up",
    schedule: { kind: "every", everyMs: 6 * hour },
    state: {
      lastRunStatus: "error",
      lastError: "Sign-in rejected",
      lastRunAtMs: at(2 * hour + 38 * minute),
    },
  }),
  cronJob("morning-brief", "morning-brief", {
    displayName: "Morning brief",
    description: "Your day, every morning",
    schedule: daily,
    state: { lastRunStatus: "ok", lastRunAtMs: at(15 * hour) },
  }),
  cronJob("price-drops", "price-drops", {
    displayName: "Price watch",
    description: "Price drops on things you bought",
    schedule: { kind: "every", everyMs: 24 * hour },
    state: { lastRunStatus: "ok", lastRunAtMs: at(16 * hour + 30 * minute) },
  }),
];
export const historyWatchJobIds = new Set(["bill-watch", "price-drops"]);

// cron.runs ids as the Gateway records them: a scheduled run's receipt-backed id, or the public
// request id of a run started by hand. Neither is an id audit.run.inspect resolves.
const scheduledRunId = (jobId: string, startedAt: number) =>
  `${createCronExecutionId(jobId, startedAt)}:${createCronScheduledRunId("jobs", jobId, startedAt)}`;

const run = (jobId: string, offset: number, entry: Partial<CronRunLogEntry>): CronRunLogEntry => ({
  ts: at(offset),
  runAtMs: at(offset),
  jobId,
  action: "finished",
  runId: scheduledRunId(jobId, at(offset)),
  sessionKey: `agent:main:cron:${jobId}:run:${at(offset)}`,
  durationMs: 41_000,
  ...entry,
});

export const historyRuns: CronRunLogEntry[] = [
  run("bill-watch", 2 * hour + 38 * minute, {
    status: "error",
    error: "Sign-in rejected for the third time; paused itself.",
    jobName: "bill-watch",
  }),
  run("morning-brief", 15 * hour, {
    status: "ok",
    result: {
      outcome: "done",
      summary: "Sent the brief: 4 items, one deadline (school form due Friday).",
    },
    jobName: "morning-brief",
  }),
  run("price-drops", 16 * hour + 30 * minute, {
    runId: "cron-request.5f0c2a1e-8d4b-4c61-9a3e-2b7d9e14c0aa",
    status: "ok",
    result: { outcome: "no_change", summary: "Checked 11 orders. Nothing changed." },
    jobName: "price-drops",
  }),
  run("dentist-reminder", 26 * hour + 10 * minute, {
    status: "ok",
    summary: "Sent the reminder for the dentist appointment.",
    jobName: "Dentist reminder",
  }),
];

export const historyQuestion = {
  id: "question-camping",
  questions: [
    {
      questionId: "weekend",
      header: "Camping",
      question: "Which weekend for the camping trip?",
      options: [
        { label: "First weekend", value: "first" },
        { label: "Second weekend", value: "second" },
      ],
    },
  ],
  agentId: "main",
  sessionKey: historyKeys.camping,
  createdAtMs: at(24 * hour + 50 * minute),
  expiresAtMs: historyNow + hour,
  status: "pending",
};

export const historyApproval = {
  id: "approval-quote",
  createdAtMs: at(18 * minute),
  expiresAtMs: historyNow + hour,
  request: { command: "send-quote --to roofer", agentId: "main", sessionKey: historyKeys.roof },
};

function historyPulse(sessions: readonly { lastActivityAt: number }[]) {
  const boundaries = activityPulseBoundaries("7d", historyNow);
  const buckets = boundaries
    .slice(1)
    .map(
      (end, index) =>
        sessions.filter(
          (row) => row.lastActivityAt >= boundaries[index]! && row.lastActivityAt < end,
        ).length,
    );
  return {
    since: boundaries[0]!,
    until: boundaries.at(-1)!,
    buckets,
    sessions: sessions.length,
    started: sessions.length,
    running: 0,
    people: 1,
  };
}

export function historyListing(sessions = historySessions, running = 0) {
  return {
    ...chatSessionListResponse(sessions),
    activityPulse: { ...historyPulse(sessions), running },
  };
}

export function historyCompactJobs(jobs = historyJobs) {
  return {
    ...cronList(jobs, "history-1"),
    jobs: jobs.map((job) => ({
      ...compactCronJobFixture(job),
      ...(job.displayName ? { displayName: job.displayName } : {}),
      ...(historyWatchJobIds.has(job.id) ? { trigger: true as const } : {}),
    })),
  };
}

export async function installHistoryGateway(
  page: Page,
  options: {
    runs?: CronRunLogEntry[];
    sessions?: typeof historySessions;
    jobs?: CronJob[];
    /** The active-only Now list; the running taxes conversation by default. */
    active?: Array<
      Record<string, unknown> & { key: string; kind: string; label: string; updatedAt: number }
    >;
    methods?: string[];
  } = {},
) {
  const jobs = options.jobs ?? historyJobs;
  const active = options.active ?? [historyRunningSession];
  const gateway = await installMockGateway(page, {
    sessions: [...(options.sessions ?? historySessions), ...active],
    featureMethods: [
      ...cronSidebarFeatureMethods,
      "cron.runs",
      "question.list",
      ...(options.methods ?? []),
    ],
    methodResponses: {
      "sessions.list": {
        cases: [
          {
            match: { activeOnly: true },
            response: chatSessionListResponse(active),
          },
          {
            match: {},
            response: historyListing(options.sessions, options.active ? active.length : 0),
          },
        ],
      },
      "cron.list": {
        cases: [
          { match: { compact: true }, response: historyCompactJobs(jobs) },
          { response: cronList(jobs, "history-1") },
        ],
      },
      "cron.get": { cases: jobs.map((job) => ({ match: { id: job.id }, response: job })) },
      "cron.status": { enabled: true, triggersEnabled: true, jobs: jobs.length },
      "question.list": { questions: [historyQuestion] },
    },
  });
  // cron.runs as the Gateway answers it: newest first by `ts`, inside a window of run start times
  // (`sinceMs` inclusive, `untilMs` exclusive), with total, hasMore and nextOffset counting only
  // the runs in the window. The automation page reads a linked run by its job and run id.
  await page.addInitScript((ledger) => {
    const mock = (window as MockGatewayWindow).openclawControlUiE2eGateway!;
    mock.setRequestHandler("cron.runs", ({ params, respond }) => {
      const read = (params ?? {}) as {
        scope?: string;
        id?: string;
        runId?: string;
        sinceMs?: number;
        untilMs?: number;
        limit?: number;
        offset?: number;
      };
      if (
        read.sinceMs !== undefined &&
        read.untilMs !== undefined &&
        read.sinceMs >= read.untilMs
      ) {
        respond({
          __mockError: { code: "INVALID_REQUEST", message: "sinceMs must be less than untilMs" },
        });
        return;
      }
      const matches = ledger
        .filter((entry) => {
          const startedAt = entry.runAtMs ?? entry.ts;
          return (
            (read.scope !== "job" || entry.jobId === read.id) &&
            (!read.runId || entry.runId === read.runId) &&
            (read.sinceMs === undefined || startedAt >= read.sinceMs) &&
            (read.untilMs === undefined || startedAt < read.untilMs)
          );
        })
        .toSorted((left, right) => right.ts - left.ts);
      const offset = read.offset ?? 0;
      const limit = read.limit ?? 50;
      const entries = matches.slice(offset, offset + limit);
      const next = offset + entries.length;
      respond({
        entries,
        total: matches.length,
        offset,
        limit,
        hasMore: next < matches.length,
        nextOffset: next < matches.length ? next : null,
      });
    });
  }, options.runs ?? historyRuns);
  return gateway;
}
