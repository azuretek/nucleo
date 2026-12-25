// The one rule set every attention transport and the Control UI decide by, so a phone, a desktop
// window and a browser never disagree about whether an approval, a question or a reply interrupts
// someone. A page reports what it shows: whether the app is in front, which session is on screen and
// whether that session's latest message is in view. From that report:
//
//   1. viewing that session at its latest message: nothing at all;
//   2. viewing that session scrolled up: nothing, the chat's "new reply" pill shows it;
//   3. in the app on something else: an in-app banner the Control UI renders, no system notification;
//   4. not in front (hidden, in the background, the phone locked): a system notification.
//
// A page that reports no session (an older client) is in front as before: no system notification,
// which is what native push did for a present device before sessions were reported.
//
// 5. Housekeeping: each alert names its session's thread, so a new alert for a session replaces the
// previous one, and a session's delivered notifications are cleared once it is viewed; approvals and
// questions are time-sensitive because they block work, replies are not.

/** What one page reports it shows. */
export type AttentionPageView = {
  /** The app is in front: its page is visible, and focused where a window can lose focus. */
  inFront: boolean;
  /**
   * The session on screen, null when the page shows something else, and absent for a client
   * that does not report one.
   */
  sessionKey?: string | null;
  /** Whether the latest message of that session is in view; absent reads as at the latest. */
  atLatest?: boolean;
};

/** How an alert reaches someone, quietest first. */
export const ATTENTION_OUTCOMES = ["none", "pill", "banner", "system"] as const;
export type AttentionOutcome = (typeof ATTENTION_OUTCOMES)[number];

/** What the alert is about: its one session, when it has exactly one. */
export type AttentionItem = { sessionKey?: string };

export type SameSession = (a: string, b: string) => boolean;

const exactSession: SameSession = (a, b) => a === b;

/** How one page shows an alert about `item` (rules 1 to 4). */
export function decideAttention(
  view: AttentionPageView | undefined,
  item: AttentionItem,
  sameSession: SameSession = exactSession,
): AttentionOutcome {
  if (!view?.inFront) {
    return "system";
  }
  if (view.sessionKey === undefined) {
    return "banner";
  }
  if (item.sessionKey && view.sessionKey && sameSession(item.sessionKey, view.sessionKey)) {
    return view.atLatest === false ? "pill" : "none";
  }
  return "banner";
}

/**
 * The quietest of several pages' outcomes: someone looking on any one page is looking. No page at
 * all is a system notification.
 */
export function quietestAttention(outcomes: Iterable<AttentionOutcome>): AttentionOutcome {
  let quietest = ATTENTION_OUTCOMES.length - 1;
  for (const outcome of outcomes) {
    quietest = Math.min(quietest, ATTENTION_OUTCOMES.indexOf(outcome));
  }
  return ATTENTION_OUTCOMES[quietest] ?? "system";
}

/**
 * Why a transport that shows system notifications skips a recipient, or undefined to send:
 * `viewing` for rules 1 and 2, `present` for rule 3 (the Control UI shows the banner).
 */
export function attentionSkipReason(outcome: AttentionOutcome): "viewing" | "present" | undefined {
  if (outcome === "none" || outcome === "pill") {
    return "viewing";
  }
  return outcome === "banner" ? "present" : undefined;
}

/** How strongly an alert may interrupt: iOS's interruption level names. */
export type AttentionInterruption = "time-sensitive" | "active";

const BLOCKING_CATEGORIES: ReadonlySet<string> = new Set(["approval-requested", "agent-question"]);

/** Approvals and questions block work, so they are time-sensitive; everything else is not. */
export function attentionInterruption(category: string): AttentionInterruption {
  return BLOCKING_CATEGORIES.has(category) ? "time-sensitive" : "active";
}

/**
 * The thread an alert belongs to: its session, or its category for an alert about no one session.
 * A new alert in a thread replaces the one before it, and viewing the session clears its thread.
 */
export function attentionThread(item: {
  category: string;
  sessionKeys: readonly string[];
}): string {
  return item.sessionKeys.length === 1 && item.sessionKeys[0] ? item.sessionKeys[0] : item.category;
}

/** The one session an alert is about, for deciding with `decideAttention`. */
export function attentionItem(item: { sessionKeys: readonly string[] }): AttentionItem {
  return item.sessionKeys.length === 1 && item.sessionKeys[0]
    ? { sessionKey: item.sessionKeys[0] }
    : {};
}
