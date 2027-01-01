// @vitest-environment node
import { expect, it } from "vitest";
import type { CronCompactJob, GatewaySessionRow } from "../../api/types.ts";
import type { ExecApprovalRequest } from "../../app/exec-approval.ts";
import {
  activityLandingTab,
  composeNeedsYou,
  groupNeedsYou,
  needsYouSessionKeys,
  type NeedsYouItem,
  type NeedsYouSources,
} from "./needs-you.ts";

const at = 1_800_000_000_000;

function job(overrides: Partial<CronCompactJob>): CronCompactJob {
  return {
    id: "job-bills",
    name: "bills",
    displayName: "Bill watch",
    enabled: true,
    updatedAtMs: at,
    nextRunAt: null,
    nextRunAtMs: null,
    scheduleKind: "cron",
    lastRunAt: null,
    lastRunAtMs: at - 60_000,
    lastRunStatus: "ok",
    lastRunError: null,
    ...overrides,
  } as CronCompactJob;
}

function sources(overrides: Partial<NeedsYouSources>): NeedsYouSources {
  return {
    basePath: "/ui",
    approvals: [],
    questions: [],
    automations: [],
    isAutomationResultRead: () => false,
    outbox: [],
    sessions: [],
    session: (sessionKey) => ({
      href: `/ui/chat/${encodeURIComponent(sessionKey)}`,
      options: { pathname: `/chat/${encodeURIComponent(sessionKey)}` },
    }),
    ...overrides,
  };
}

it("is empty when nothing waits on a person", () => {
  expect(
    composeNeedsYou(sources({ automations: [job({})], isAutomationResultRead: () => true })),
  ).toEqual([]);
});

it("lists a pending approval that opens its review page", () => {
  const approval = {
    id: "approval-1",
    kind: "exec",
    request: { command: "send-quote --to roofer", sessionKey: "agent:main:roof" },
    createdAtMs: at,
    expiresAtMs: at + 60_000,
  } as ExecApprovalRequest;
  expect(composeNeedsYou(sources({ approvals: [approval] }))).toEqual([
    expect.objectContaining({
      kind: "approval",
      title: "send-quote --to roofer",
      atMs: at,
      href: "/ui/approve/approval-1",
    }),
  ]);
});

it("lists an unanswered agent question that opens its answer page", () => {
  const items = composeNeedsYou(
    sources({
      questions: [
        {
          id: "question-1",
          questions: [{ questionId: "q", header: "Trip", question: "Which weekend?", options: [] }],
          sessionKey: "agent:main:trip",
          createdAtMs: at,
          status: "pending",
        },
        {
          id: "question-2",
          questions: [
            { questionId: "q", header: "Old", question: "Already answered", options: [] },
          ],
          createdAtMs: at,
          status: "answered",
        },
      ],
    }),
  );
  expect(items).toEqual([
    expect.objectContaining({
      kind: "question",
      title: "Which weekend?",
      href: "/ui/ask/question-1",
    }),
  ]);
});

it("lists an automation in the Needs attention group that opens the automation", () => {
  const items = composeNeedsYou(
    sources({ automations: [job({ lastRunStatus: "error", lastRunError: "Login rejected" })] }),
  );
  expect(items).toEqual([
    expect.objectContaining({
      kind: "automationAttention",
      title: "Bill watch",
      detail: "Login rejected",
      href: "/ui/automations?job=job-bills",
      route: { id: "cron", options: { search: "?job=job-bills" } },
    }),
  ]);
});

it("lists a one-time automation that failed and turned itself off, with the state its status line reads", () => {
  const failed = job({
    id: "job-tidy",
    description: "Tidy the downloads folder once",
    enabled: false,
    scheduleKind: "at",
    schedule: { kind: "at", at: new Date(at - 86_400_000).toISOString() },
    lastRunStatus: "error",
    lastRunError: "command exited with code 1",
    lastDeliveryStatus: "not-delivered",
    lastFailureNotificationDeliveryStatus: "not-requested",
    oneShotEnded: true,
  });
  expect(composeNeedsYou(sources({ automations: [failed] }))).toEqual([
    expect.objectContaining({
      kind: "automationAttention",
      title: "Tidy the downloads folder once",
      detail: "command exited with code 1",
      href: "/ui/automations?job=job-tidy",
      automation: {
        job: failed,
        attention: {
          reasons: ["failed"],
          atMs: at - 60_000,
          alert: "none",
          summary: "command exited with code 1",
        },
      },
    }),
  ]);
});

it("lists an unread automation result that needs a person until it is read", () => {
  const result = job({
    lastMeaningfulResult: { outcome: "needs_attention", summary: "4 items, 1 deadline", atMs: at },
  });
  expect(composeNeedsYou(sources({ automations: [result] }))).toEqual([
    expect.objectContaining({
      kind: "automationResult",
      title: "Bill watch",
      detail: "4 items, 1 deadline",
      atMs: at,
      href: "/ui/automations?job=job-bills",
    }),
  ]);
  expect(
    composeNeedsYou(sources({ automations: [result], isAutomationResultRead: () => true })),
  ).toEqual([]);
});

it("keeps an ordinary unread result out of Needs you, since History reads it", () => {
  const results = (["progress", "done"] as const).map((outcome, index) =>
    job({
      id: "job-" + outcome,
      lastMeaningfulResult: { outcome, summary: "Proof passed", atMs: at + index },
    }),
  );
  expect(composeNeedsYou(sources({ automations: results }))).toEqual([]);
});

it("lists a result its automation flagged as blocked or needing attention", () => {
  const results = (["blocked", "needs_attention", "progress"] as const).map((outcome, index) =>
    job({
      id: "job-" + outcome,
      lastMeaningfulResult: { outcome, summary: outcome, atMs: at + index },
    }),
  );
  expect(
    composeNeedsYou(sources({ automations: results })).map((item) => [item.kind, item.detail]),
  ).toEqual([
    ["automationResult", "needs_attention"],
    ["automationResult", "blocked"],
  ]);
});

it("follows each automation's result attention: always lists any unread result, never lists none", () => {
  const items = composeNeedsYou(
    sources({
      automations: [
        job({
          id: "job-always",
          resultAttention: "always",
          lastMeaningfulResult: { outcome: "progress", summary: "Weekly digest", atMs: at },
        }),
        job({
          id: "job-never",
          resultAttention: "never",
          lastMeaningfulResult: { outcome: "needs_attention", summary: "Pick one", atMs: at },
        }),
        job({
          id: "job-flagged",
          resultAttention: "flagged",
          lastMeaningfulResult: { outcome: "done", summary: "Nothing to do", atMs: at },
        }),
      ],
    }),
  );
  expect(items.map((item) => [item.kind, item.detail])).toEqual([
    ["automationResult", "Weekly digest"],
  ]);
});

it("still lists a failing automation whatever its result attention", () => {
  const failing = job({
    resultAttention: "never",
    lastRunStatus: "error",
    lastRunError: "Login rejected",
    lastMeaningfulResult: { outcome: "progress", summary: "Earlier result", atMs: at - 1 },
  });
  expect(composeNeedsYou(sources({ automations: [failing] })).map((item) => item.kind)).toEqual([
    "automationAttention",
  ]);
});

it("leaves out an automation whose failed check a later healthy check recovered", () => {
  const failure = {
    lastRunStatus: "error" as const,
    lastRunError: "cron trigger evaluation failed (timeout)",
  };
  const items = composeNeedsYou(
    sources({
      automations: [
        job({ id: "job-recovered", ...failure, lastRunRecoveredAtMs: at }),
        job({ id: "job-still-failing", ...failure }),
      ],
    }),
  );
  expect(items.map((item) => item.id)).toEqual([
    JSON.stringify(["automationAttention", "job-still-failing"]),
  ]);
});

it("titles an automation row as Watching does: description, else display name, else name", () => {
  const items = composeNeedsYou(
    sources({
      automations: [
        job({
          id: "job-bills",
          description: "The electric bill going up",
          lastRunStatus: "error",
          lastRunError: "Login rejected",
        }),
        job({
          id: "job-brief",
          displayName: "Morning brief",
          lastDeliveryStatus: "not-delivered",
          lastDeliveryError: "Messages channel offline",
        }),
        job({
          id: "job-prices",
          name: "price-drops",
          displayName: undefined,
          lastMeaningfulResult: { outcome: "blocked", summary: "One refund is possible", atMs: at },
        }),
      ],
    }),
  );
  expect(items.map((item) => [item.kind, item.title])).toEqual([
    ["automationAttention", "The electric bill going up"],
    ["deliveryFailed", "Morning brief"],
    ["automationResult", "price-drops"],
  ]);
});

it("lists a session paused for review that opens the conversation", () => {
  const paused = {
    key: "agent:main:taxes",
    agentId: "main",
    kind: "direct",
    label: "Quarterly taxes prep",
    updatedAt: at,
    providerReview: {
      id: "review-1",
      runId: "run-1",
      explanation: "Paused by the provider",
      canContinue: true,
    },
  } as GatewaySessionRow;
  const items = composeNeedsYou(
    sources({
      sessions: [paused, { ...paused, key: "agent:main:other", providerReview: undefined }],
    }),
  );
  expect(items).toEqual([
    expect.objectContaining({
      kind: "sessionReview",
      title: "Quarterly taxes prep",
      detail: "Paused by the provider",
      href: "/ui/chat/agent%3Amain%3Ataxes",
      route: { id: "chat", options: { pathname: "/chat/agent%3Amain%3Ataxes" } },
    }),
  ]);
});

it("lists a failed delivery from an automation and from a message that could not be sent", () => {
  const items = composeNeedsYou(
    sources({
      automations: [
        job({
          id: "job-brief",
          displayName: "Morning brief",
          lastDeliveryStatus: "not-delivered",
          lastDeliveryError: "Messages channel offline",
        }),
      ],
      outbox: [{ id: "item-1", sessionKey: "agent:main:roof", held: false }],
    }),
  );
  expect(items.map((item) => [item.kind, item.title ?? null, item.href])).toEqual([
    ["deliveryFailed", null, "/ui/chat/agent%3Amain%3Aroof"],
    ["deliveryFailed", "Morning brief", "/ui/automations?job=job-brief"],
  ]);
});

it("names the conversations waiting on a person, for History's Needs you outcome", () => {
  const keys = needsYouSessionKeys(
    sources({
      approvals: [
        {
          id: "approval-quote",
          request: { command: "send-quote", sessionKey: "agent:main:roof" },
          createdAtMs: at,
          expiresAtMs: at + 60_000,
        } as ExecApprovalRequest,
      ],
      questions: [
        {
          id: "question-camping",
          questions: [],
          sessionKey: "agent:main:camping",
          createdAtMs: at,
          status: "pending",
        },
        {
          id: "question-answered",
          questions: [],
          sessionKey: "agent:main:answered",
          createdAtMs: at,
          status: "answered",
        },
      ] as NeedsYouSources["questions"],
      outbox: [
        { id: "held", sessionKey: "agent:main:held", held: true },
        { id: "failed", sessionKey: "agent:main:failed", held: false },
      ],
      sessions: [
        { key: "agent:main:review", kind: "direct", providerReview: { id: "r" } },
        { key: "agent:main:quiet", kind: "direct" },
      ] as GatewaySessionRow[],
    }),
  );
  expect([...keys].toSorted()).toEqual([
    "agent:main:camping",
    "agent:main:held",
    "agent:main:review",
    "agent:main:roof",
  ]);
});

it("groups Needs you as Decisions, Automations and Conversations, keeping each group's order", () => {
  const item = (kind: NeedsYouItem["kind"], id: string, route?: "chat" | "cron"): NeedsYouItem => ({
    id,
    kind,
    href: "/" + id,
    ...(route ? { route: { id: route, options: {} } } : {}),
  });
  const approval = item("approval", "approval");
  const question = item("question", "question");
  const review = item("sessionReview", "review", "chat");
  const broken = item("automationAttention", "broken", "cron");
  const notSent = item("deliveryFailed", "not-sent", "cron");
  const failedMessage = item("deliveryFailed", "failed-message", "chat");
  const result = item("automationResult", "result", "cron");
  expect(
    groupNeedsYou([approval, question, review, broken, notSent, failedMessage, result]),
  ).toEqual([
    { group: "decisions", items: [approval, question] },
    { group: "automations", items: [broken, notSent, result] },
    { group: "conversations", items: [review, failedMessage] },
  ]);
  expect(groupNeedsYou([result])).toEqual([{ group: "automations", items: [result] }]);
  expect(groupNeedsYou([])).toEqual([]);
});

it.each([
  ["something waits", { settled: true, count: 2 }, "needs-you"],
  [
    "something already waits while the reads are still answering",
    { settled: false, count: 1 },
    "needs-you",
  ],
  ["nothing waits", { settled: true, count: 0 }, "now"],
  ["the reads have not answered yet", { settled: false, count: 0 }, undefined],
] as const)("lands a bare Activity link when %s", (_case, needsYou, expected) => {
  expect(activityLandingTab(needsYou)).toBe(expected);
});
