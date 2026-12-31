import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { NOTIFICATION_PUSH_BODY_MAX } from "../cron/automation-result-text.js";
import { truncateGraphemes } from "../infra/notification-text.js";
import {
  prepareNotificationAgentName,
  readNotificationAgentLabels,
} from "./notification-authority.js";
import {
  approvalNotificationIntent,
  approvalRequestDetail,
  foldNotificationSubtitle,
  renderNotificationCopy,
  renderPushNotificationCopy,
  resolveEventNotificationIntent,
  type NotificationIntent,
} from "./notification-intent.js";

const SESSION = "agent:research:taxes";
const labels = { sessionLabel: "Taxes 2026", agentName: "Wren" };

function required(intent: NotificationIntent | null): NotificationIntent {
  if (!intent) {
    throw new Error("expected an intent");
  }
  return intent;
}

const finished = required(
  resolveEventNotificationIntent(
    "chat",
    {
      state: "final",
      sessionKey: SESSION,
      runId: "run-7",
      message: { role: "assistant", content: "The return is filed." },
    },
    {
      agentId: "research",
      sessionKeys: [SESSION],
      notificationRun: { automation: false, replied: true },
    },
  ),
);
const question = required(
  resolveEventNotificationIntent(
    "question.requested",
    { id: "q-1", sessionKey: SESSION, questions: [{ question: "Which year should I file?" }] },
    { agentId: "research", sessionKeys: [SESSION] },
  ),
);
const approval = approvalNotificationIntent({
  approvalId: "appr-1",
  terminal: false,
  agentId: "research",
  sessionKey: SESSION,
  canReceive: () => true,
  detail: approvalRequestDetail({ command: "rm -rf build" }),
});

let workspace: string | undefined;
afterEach(async () => {
  if (workspace) {
    await rm(workspace, { recursive: true, force: true });
    workspace = undefined;
  }
});

describe("the agent a notification names", () => {
  it("uses its configured identity, then its roster name, and its id only without either", () => {
    const named = (research: Record<string, unknown>) =>
      readNotificationAgentLabels(finished, {
        agents: { entries: { main: {}, research } },
      } as OpenClawConfig);
    expect(named({ name: "Roster", identity: { name: "Wren" } })).toEqual({ agentName: "Wren" });
    expect(named({ name: "Roster" })).toEqual({ agentName: "Roster" });
    expect(named({})).toEqual({ agentName: "research" });
  });

  it("reads a name that only the agent's workspace identity file holds", async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), "notification-identity-"));
    await writeFile(path.join(workspace, "IDENTITY.md"), "# Identity\n\n- **Name:** Wren\n");
    const cfg = {
      agents: { entries: { main: {}, research: { workspace } } },
    } as OpenClawConfig;
    const prepared = await prepareNotificationAgentName(finished, cfg);
    expect(prepared).toEqual({ agentId: "research", name: "Wren" });
    expect(readNotificationAgentLabels(finished, cfg, prepared).agentName).toBe("Wren");
    // Without the prepared read the id still names it, never nothing.
    expect(readNotificationAgentLabels(finished, cfg).agentName).toBe("research");
  });

  it("marks the Gateway's default agent", () => {
    expect(
      readNotificationAgentLabels(finished, {
        agents: { entries: { research: { identity: { name: "Wren" } } } },
      } as OpenClawConfig),
    ).toEqual({ agentName: "Wren", agentIsDefault: true });
    expect(readNotificationAgentLabels(finished, {} as OpenClawConfig)).toEqual({
      agentName: "research",
    });
  });
});

describe("attention copy", () => {
  it("is titled by the session alone, with a guest agent on the subtitle", () => {
    expect(renderNotificationCopy(finished, "identified", labels)).toEqual({
      title: "Taxes 2026",
      subtitle: "Wren",
      body: "Reply ready",
    });
    expect(
      renderNotificationCopy(finished, "identified", { ...labels, agentIsDefault: true }),
    ).toEqual({ title: "Taxes 2026", body: "Reply ready" });
    // Without a session label the agent is the title, and nothing repeats it.
    expect(renderNotificationCopy(finished, "identified", { agentName: "Wren" })).toEqual({
      title: "Wren",
      body: "Reply ready",
    });
  });

  it("folds the subtitle into the title for a transport without one", () => {
    expect(foldNotificationSubtitle({ title: "Taxes 2026", subtitle: "Wren", body: "b" })).toEqual({
      title: "Taxes 2026 · Wren",
      body: "b",
    });
    expect(foldNotificationSubtitle({ title: "Taxes 2026", body: "b" })).toEqual({
      title: "Taxes 2026",
      body: "b",
    });
  });

  it.each([
    { name: "reply", intent: finished, level: "private", body: "An agent completed its response." },
    { name: "reply", intent: finished, level: "identified", body: "Reply ready" },
    { name: "reply", intent: finished, level: "detailed", body: "Reply ready" },
    {
      name: "reply",
      intent: finished,
      level: "detailed",
      summary: "Filed the 2025 return; the refund arrives in about three weeks.",
      body: "Filed the 2025 return; the refund arrives in about three weeks.",
    },
    { name: "question", intent: question, level: "identified", body: "Answer needed" },
    { name: "question", intent: question, level: "detailed", body: "Which year should I file?" },
    { name: "approval", intent: approval, level: "identified", body: "Approval needed" },
    { name: "approval", intent: approval, level: "detailed", body: "Approve: rm -rf build" },
  ] as const)(
    "words a $name at $level as the content alone",
    ({ intent, level, summary, body }) => {
      const copy = renderPushNotificationCopy(intent, level, labels, summary);
      expect(copy.body).toBe(body);
      expect(copy.body).not.toMatch(/^(The agent|Nothing needed|Answer:)/u);
    },
  );

  it("cuts a push body to what a lock screen shows, between user-visible characters", () => {
    const family = "\u{1F469}\u200D\u{1F469}\u200D\u{1F467}";
    const body = renderPushNotificationCopy(finished, "detailed", labels, family.repeat(300)).body;
    const segments = Array.from(
      new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(body),
    );
    expect(segments).toHaveLength(NOTIFICATION_PUSH_BODY_MAX);
    expect(body).toBe(`${family.repeat(NOTIFICATION_PUSH_BODY_MAX - 1)}\u2026`);
    // A chat message is not a lock screen and keeps its whole body.
    expect(renderNotificationCopy(finished, "detailed", labels, family.repeat(300)).body).toBe(
      family.repeat(300),
    );
    expect(truncateGraphemes("\u{1F1FA}\u{1F1F8}".repeat(5), 3)).toBe(
      `${"\u{1F1FA}\u{1F1F8}".repeat(2)}\u2026`,
    );
  });
});
