// The cases the Gateway's transports and the Control UI are both tested against, one or more per
// rule in attention-rules.ts, so the two sides cannot drift apart. Session A is on screen; an
// alert is about A or about B.
import type { AttentionOutcome, AttentionPageView } from "./attention-rules.js";

export const SESSION_A = "agent:main:dashboard:session-a";
export const SESSION_B = "agent:main:dashboard:session-b";

export type AttentionRuleCase = {
  rule: 1 | 2 | 3 | 4;
  name: string;
  /** What the page reports; absent is a device with no connection at all. */
  view?: AttentionPageView;
  /** The session the alert is about. */
  sessionKey?: string;
  outcome: AttentionOutcome;
  /** What a transport that shows system notifications logs when it skips. */
  skip?: "viewing" | "present";
};

export const ATTENTION_RULE_CASES: readonly AttentionRuleCase[] = [
  {
    rule: 1,
    name: "viewing that session at its latest message",
    view: { inFront: true, sessionKey: SESSION_A, atLatest: true },
    sessionKey: SESSION_A,
    outcome: "none",
    skip: "viewing",
  },
  {
    rule: 1,
    name: "viewing that session, at-latest not reported",
    view: { inFront: true, sessionKey: SESSION_A },
    sessionKey: SESSION_A,
    outcome: "none",
    skip: "viewing",
  },
  {
    rule: 2,
    name: "viewing that session scrolled up",
    view: { inFront: true, sessionKey: SESSION_A, atLatest: false },
    sessionKey: SESSION_A,
    outcome: "pill",
    skip: "viewing",
  },
  {
    rule: 3,
    name: "in the app on a different session",
    view: { inFront: true, sessionKey: SESSION_A, atLatest: true },
    sessionKey: SESSION_B,
    outcome: "banner",
    skip: "present",
  },
  {
    rule: 3,
    name: "in the app on a page that is not a session",
    view: { inFront: true, sessionKey: null },
    sessionKey: SESSION_B,
    outcome: "banner",
    skip: "present",
  },
  {
    rule: 3,
    name: "in the app, about no one session",
    view: { inFront: true, sessionKey: SESSION_A, atLatest: true },
    outcome: "banner",
    skip: "present",
  },
  {
    rule: 4,
    name: "app not in front, on that very session",
    view: { inFront: false, sessionKey: SESSION_A, atLatest: true },
    sessionKey: SESSION_A,
    outcome: "system",
  },
  {
    rule: 4,
    name: "app not in front, on another session",
    view: { inFront: false, sessionKey: SESSION_A, atLatest: true },
    sessionKey: SESSION_B,
    outcome: "system",
  },
  {
    rule: 4,
    name: "no page open at all",
    sessionKey: SESSION_B,
    outcome: "system",
  },
];

/** Rule 5: the thread and how strongly each category interrupts. */
export const ATTENTION_HOUSEKEEPING_CASES = [
  {
    category: "approval-requested",
    sessionKeys: [SESSION_A],
    thread: SESSION_A,
    interruption: "time-sensitive",
  },
  {
    category: "agent-question",
    sessionKeys: [SESSION_A],
    thread: SESSION_A,
    interruption: "time-sensitive",
  },
  {
    category: "agent-finished",
    sessionKeys: [SESSION_B],
    thread: SESSION_B,
    interruption: "active",
  },
  {
    category: "human-mentioned",
    sessionKeys: [],
    thread: "human-mentioned",
    interruption: "active",
  },
] as const;
