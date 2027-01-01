import type { CronCompactJob, GatewaySessionRow } from "../../api/types.ts";
import {
  CONTROL_UI_DOCUMENT_ROUTE_PATHS,
  normalizeBasePath,
  pathForRoute,
} from "../../app-route-paths.ts";
import { approvalReviewPath, compactApprovalCommand } from "../../app/approval-presentation.ts";
import type { ApplicationNavigationOptions } from "../../app/context.ts";
import type { ExecApprovalRequest } from "../../app/exec-approval.ts";
import type { QuestionPrompt } from "../../app/question-prompt.ts";
import {
  automationAttention,
  type AutomationAttention,
} from "../../lib/cron/automation-attention.ts";
import { automationListGroup } from "../../lib/cron/automation-groups.ts";
import { automationTitle } from "../../lib/cron/automation-title.ts";
import { automationResultNeedsPerson } from "../../lib/cron/result-attention.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";

export const needsYouKinds = [
  "approval",
  "question",
  "sessionReview",
  "automationAttention",
  "deliveryFailed",
  "automationResult",
] as const;
export type NeedsYouKind = (typeof needsYouKinds)[number];

type SessionTarget = { href: string; options: ApplicationNavigationOptions };

export type NeedsYouItem = {
  id: string;
  kind: NeedsYouKind;
  /** Source text; the view supplies copy when the source has none. */
  title?: string;
  detail?: string;
  atMs?: number;
  href: string;
  route?: { id: "chat" | "cron"; options: ApplicationNavigationOptions };
  automation?: { job: CronCompactJob; attention: AutomationAttention };
};

export type NeedsYouSources = {
  basePath: string;
  approvals: readonly ExecApprovalRequest[];
  questions: readonly Pick<
    QuestionPrompt,
    "id" | "message" | "questions" | "sessionKey" | "agentId" | "createdAtMs" | "status"
  >[];
  automations: readonly CronCompactJob[];
  isAutomationResultRead: (jobId: string, atMs: number) => boolean;
  outbox: readonly { id: string; sessionKey: string; agentId?: string; held: boolean }[];
  sessions: readonly GatewaySessionRow[];
  session: (sessionKey: string, agentId?: string) => SessionTarget;
};

function sessionItem(
  sources: NeedsYouSources,
  item: Omit<NeedsYouItem, "href" | "route">,
  sessionKey: string,
  agentId?: string,
): NeedsYouItem {
  const target = sources.session(sessionKey, agentId);
  return { ...item, href: target.href, route: { id: "chat", options: target.options } };
}

function automationItem(
  sources: NeedsYouSources,
  kind: NeedsYouKind,
  job: CronCompactJob,
  detail: string | null | undefined,
  atMs: number | null | undefined,
  attention?: AutomationAttention,
): NeedsYouItem {
  const search = `?job=${encodeURIComponent(job.id)}`;
  return {
    id: JSON.stringify([kind, job.id]),
    kind,
    title: automationTitle(job).title,
    ...(detail?.trim() ? { detail: detail.trim() } : {}),
    ...(atMs != null ? { atMs } : {}),
    href: `${pathForRoute("cron", sources.basePath)}${search}`,
    route: { id: "cron", options: { search } },
    ...(attention ? { automation: { job, attention } } : {}),
  };
}

export function needsYouSessionKeys(
  sources: Pick<NeedsYouSources, "approvals" | "questions" | "outbox" | "sessions">,
): Set<string> {
  const keys = new Set<string>();
  for (const approval of sources.approvals) {
    if (approval.request.sessionKey) {
      keys.add(approval.request.sessionKey);
    }
  }
  for (const question of sources.questions) {
    if (question.status === "pending" && question.sessionKey) {
      keys.add(question.sessionKey);
    }
  }
  for (const entry of sources.outbox) {
    if (entry.held) {
      keys.add(entry.sessionKey);
    }
  }
  for (const row of sources.sessions) {
    if (row.providerReview) {
      keys.add(row.key);
    }
  }
  return keys;
}

/** Everything waiting on a person, composed from reads the Control UI already holds. */
export function composeNeedsYou(sources: NeedsYouSources): NeedsYouItem[] {
  const items: NeedsYouItem[] = [];
  for (const approval of sources.approvals) {
    const title = approval.pluginTitle?.trim() || compactApprovalCommand(approval.request.command);
    items.push({
      id: JSON.stringify(["approval", approval.id]),
      kind: "approval",
      ...(title ? { title } : {}),
      atMs: approval.createdAtMs,
      href: approvalReviewPath(approval, sources.basePath),
    });
  }
  for (const question of sources.questions) {
    if (question.status !== "pending") {
      continue;
    }
    const title = question.questions[0]?.question.trim() || question.message?.trim();
    items.push({
      id: JSON.stringify(["question", question.id]),
      kind: "question",
      ...(title ? { title } : {}),
      atMs: question.createdAtMs,
      href: `${normalizeBasePath(sources.basePath)}${CONTROL_UI_DOCUMENT_ROUTE_PATHS.question}/${encodeURIComponent(question.id)}`,
    });
  }
  for (const row of sources.sessions) {
    if (!row.providerReview) {
      continue;
    }
    const explanation = row.providerReview.explanation?.trim();
    items.push(
      sessionItem(
        sources,
        {
          id: JSON.stringify([
            "sessionReview",
            row.agentId ?? null,
            row.key,
            row.providerReview.id,
          ]),
          kind: "sessionReview",
          title: resolveSessionDisplayName(row.key, row),
          ...(explanation ? { detail: explanation } : {}),
          ...(row.updatedAt != null ? { atMs: row.updatedAt } : {}),
        },
        row.key,
        row.agentId ?? undefined,
      ),
    );
  }
  for (const entry of sources.outbox) {
    items.push(
      sessionItem(
        sources,
        {
          id: JSON.stringify(["outbox", entry.agentId ?? null, entry.sessionKey, entry.id]),
          kind: entry.held ? "sessionReview" : "deliveryFailed",
        },
        entry.sessionKey,
        entry.agentId,
      ),
    );
  }
  const nowMs = Date.now();
  for (const job of sources.automations) {
    const attention = automationAttention(job, nowMs);
    if (attention) {
      const kind = attention.reasons.every((reason) => reason === "notDelivered")
        ? "deliveryFailed"
        : "automationAttention";
      items.push(automationItem(sources, kind, job, attention.summary, attention.atMs, attention));
    } else if (
      // An unread result needs a person only when its automation says so; History lists the rest.
      automationListGroup(job, sources.isAutomationResultRead) === "results" &&
      job.lastMeaningfulResult &&
      automationResultNeedsPerson(job)
    ) {
      items.push(
        automationItem(
          sources,
          "automationResult",
          job,
          job.lastMeaningfulResult.summary,
          job.lastMeaningfulResult.atMs,
        ),
      );
    }
  }
  const order = (item: NeedsYouItem) => needsYouKinds.indexOf(item.kind);
  return items.toSorted(
    (left, right) =>
      order(left) - order(right) || (right.atMs ?? Infinity) - (left.atMs ?? Infinity),
  );
}

export const needsYouGroups = ["decisions", "automations", "conversations"] as const;
export type NeedsYouGroup = (typeof needsYouGroups)[number];

export function groupNeedsYou(
  items: readonly NeedsYouItem[],
): { group: NeedsYouGroup; items: NeedsYouItem[] }[] {
  const groupOf = (item: NeedsYouItem): NeedsYouGroup =>
    item.kind === "approval" || item.kind === "question"
      ? "decisions"
      : item.route?.id === "cron"
        ? "automations"
        : "conversations";
  return needsYouGroups.flatMap((group) => {
    const members = items.filter((item) => groupOf(item) === group);
    return members.length > 0 ? [{ group, items: members }] : [];
  });
}

export function activityLandingTab(needsYou: {
  settled: boolean;
  count: number;
}): "needs-you" | "now" | undefined {
  return needsYou.count > 0 ? "needs-you" : needsYou.settled ? "now" : undefined;
}
