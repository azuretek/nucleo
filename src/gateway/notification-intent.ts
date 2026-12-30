// Transport-neutral notification content. Producers turn Gateway events into
// intents once; every destination renders and gates the same intent.
import { createHash } from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core";
import { flattenMarkdownToPlainText } from "@openclaw/normalization-core/markdown-plain-text";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type {
  WebPushDetailLevel,
  WebPushNotificationCategory,
} from "../../packages/gateway-protocol/src/schema/push.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  automationResultNotificationLines,
  automationResultText,
  NOTIFICATION_PUSH_BODY_MAX,
  stripResultLinks,
} from "../cron/automation-result-text.js";
import { automationTitle } from "../cron/automation-title.js";
import { createCronExecutionId } from "../cron/run-id.js";
import { resolveCronSessionTargetSessionKey } from "../cron/session-target.js";
import type { CronEvent, CronJob } from "../cron/types.js";
import { sanitizeExecApprovalDisplayText } from "../infra/exec-approval-text-sanitize.js";
import { truncateGraphemes } from "../infra/notification-text.js";
import { normalizeWebPushDisplayLabel } from "../infra/push-web-preferences.js";
import { redactToolPayloadText } from "../logging/redact.js";
import { formatFencedCodeBlock } from "../shared/markdown-code.js";
import { isTranscriptOnlyOpenClawAssistantMessage } from "../shared/transcript-only-openclaw-assistant.js";
import { APPROVALS_SCOPE, QUESTIONS_SCOPE } from "./method-scopes.js";
import type { OwnerAttention } from "./openclaw-id/owner-attention.js";
import { isNamedOperatorRoleEnforcementEnabled } from "./operator-role-enforcement.js";
import { ADMIN_SCOPE, READ_SCOPE } from "./operator-scopes.js";
import type { GatewayBroadcastOpts } from "./server-broadcast-types.js";
import type {
  NotificationAutomationResultFacts,
  NotificationRunFacts,
} from "./server-methods/shared-types.js";
import type { GatewayClient } from "./server-methods/types.js";
import type { prepareProjectedSessionSharing } from "./session-sharing-read.js";
import type { SessionSharingTarget } from "./session-sharing-target.types.js";
import { canReceiveSessionEvent } from "./session-sharing.js";

type NotificationCategory = WebPushNotificationCategory;
type NotificationDetailLevel = WebPushDetailLevel;

/** Current facts a destination supplies when asking whether one recipient may see an intent. */
type NotificationRecipientAccess = {
  cfg: OpenClawConfig;
  /** The recipient as a Gateway client, carrying its current scopes, profile and principal. */
  client: GatewayClient;
  /** Session sharing facts from the same authority snapshot, built on first use. */
  sessionAccess: () => {
    sharing: ReturnType<typeof prepareProjectedSessionSharing>;
    target: (sessionKey: string) => SessionSharingTarget | null;
  };
};

/** The one person a targeted intent reaches; untargeted intents reach every authorized recipient. */
type NotificationRecipient = {
  profileId: string;
  /** Joins the producer's publication before the final synchronous authority check. */
  prepare: () => Promise<void>;
  /** Fences dismissal, expiry and teardown; checked synchronously right before sending. */
  isCurrent: () => boolean;
};

/**
 * A notification independent of its transport.
 *
 * Copy is fixed when the intent is produced, except for `labelsSession`, which a
 * destination resolves from authorized session metadata in its authority snapshot.
 */
export type NotificationIntent = {
  category: NotificationCategory;
  /** Generic title for the `private` level. Names no agent, session, person or job. */
  title: string;
  /**
   * Title above `private` when no session label titles the notification, such as OpenClaw ID
   * alerts or an automation without an agent. Otherwise the agent's display name is used.
   */
  identifiedTitle?: string;
  /** Copy for the `private` detail level. Names no agent, session, person or job. */
  body: string;
  /** Copy for the `identified` and `detailed` detail levels; the session is the title. */
  identifiedBody: string;
  /** Above `private`, the session's explicit label is the title when one is authorized. */
  labelsSession?: boolean;
  /**
   * What an agent needs from the recipient. Above `private` the title is then the session alone,
   * the agent is named only when it is not the default agent, and `detailed` shows the summary
   * or detail alone.
   */
  attention?: NotificationAttention;
  /** The run whose reply the notification opens; its session path carries it as `run`. */
  runAnchor?: string;
  /** Stable dedupe key; a later intent with the same tag replaces the earlier one. */
  tag: string;
  /** Control UI path without a leading slash. Defaults to the session, then the sessions list. */
  path?: string;
  agentId?: string;
  /** About the claw rather than any agent, so the recipient's agent filter does not apply. */
  accountWide?: true;
  sessionKeys: readonly string[];
  /** Scopes every recipient needs. */
  requiredScopes: readonly string[];
  /** Extra scopes that widen visibility when the recipient currently holds them. */
  visibilityScopes?: readonly string[];
  recipient?: NotificationRecipient;
  /**
   * News about a session rather than a person: each recipient's session scope applies, so
   * "Sessions involving me" reaches only sessions they own, prompted or were mentioned in.
   */
  sessionScoped?: true;
  urgency: "normal" | "high";
  /** The producer's visibility rule. Destinations reach it only through the shared recheck. */
  canReceive: (access: NotificationRecipientAccess) => boolean;
  /** The chat conversation the run's reply went to; chat apps send nothing into it. */
  replyOrigin?: NotificationRunFacts["replyOrigin"];
  /** Sanitized conversation content shown only at the `detailed` level, under the body. */
  detail?: string;
  /** At `detailed`, `detail` is the whole body, as an automation's result line is. */
  detailOnly?: true;
  /** What a `detailed` utility-model summary describes; it replaces `detail` when generated. */
  summarySource?: NotificationSummarySource;
  /**
   * The intent's one summary, set by delivery when `summarySource` is present. Destinations
   * call it only after a `detailed` recipient passes the recheck; it never rejects.
   */
  readSummary?: () => Promise<string | undefined>;
};

/** The three alerts about one session that may ask a person to act, each titled by that session. */
export type NotificationAttention = "replied" | "question" | "approval";

export { NOTIFICATION_PUSH_BODY_MAX };

/** Conversation content a utility model condenses into a `detailed` notification body. */
export type NotificationSummarySource =
  | { kind: "agent-finished"; sessionKey: string; agentId?: string; reply: string }
  | { kind: "agent-question"; sessionKey: string; agentId?: string; question: string };

const NOTIFICATION_DETAIL_MAX_LENGTH = 240;
const NOTIFICATION_SUMMARY_INPUT_MAX_LENGTH = 4_000;
const QUESTION_DETAIL_MAX_LENGTH = NOTIFICATION_PUSH_BODY_MAX;

/**
 * Flattens conversation content, masks secrets as chat egress does, escapes it with the push
 * label sanitizer, then bounds it.
 */
export function sanitizeNotificationDetail(
  value: string | undefined,
  maxLength = NOTIFICATION_DETAIL_MAX_LENGTH,
  /** Literal text such as a command keeps its syntax instead of being read as Markdown. */
  literal = false,
): string | undefined {
  const text = sanitizeExecApprovalDisplayText(
    redactToolPayloadText(literal ? (value ?? "") : flattenMarkdownToPlainText(value ?? ""))
      .replace(/\s+/gu, " ")
      .trim(),
  );
  if (text.length <= maxLength) {
    return text || undefined;
  }
  return `${truncateUtf16Safe(text, maxLength - 1).trimEnd()}…`;
}

/** Visible text of a projected chat message, keeping the end, where replies conclude. */
function readChatMessageText(message: unknown): string | undefined {
  const content = isRecord(message) ? message.content : undefined;
  const text = (
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .flatMap((part) =>
              isRecord(part) && part.type === "text" && typeof part.text === "string"
                ? [part.text]
                : [],
            )
            .join("\n")
        : ""
  ).trim();
  return text.length > NOTIFICATION_SUMMARY_INPUT_MAX_LENGTH
    ? text.slice(-NOTIFICATION_SUMMARY_INPUT_MAX_LENGTH)
    : text || undefined;
}

function sessionEventVisibility(params: {
  event: string;
  payload?: unknown;
  agentId?: string;
  sessionKeys: readonly string[];
}): NotificationIntent["canReceive"] {
  const { event, payload, agentId, sessionKeys } = params;
  return ({ cfg, client, sessionAccess }) => {
    if (
      sessionKeys.length > 0 &&
      !canReceiveSessionEvent({
        cfg,
        client,
        prepared: sessionAccess(),
        sessionKeys,
        ...(agentId ? { agentId } : {}),
        event,
        payload,
      })
    ) {
      return false;
    }
    // Multi-user events without an authoritative session owner are not broadcast offline.
    return !(isNamedOperatorRoleEnforcementEnabled(cfg) && sessionKeys.length === 0);
  };
}

/** Maps a broadcast Gateway event to its attention notification, if it has one. */
export function resolveEventNotificationIntent(
  event: string,
  payload: unknown,
  opts?: GatewayBroadcastOpts,
): NotificationIntent | null {
  const value = isRecord(payload) ? payload : null;
  if (!value) {
    return null;
  }
  const agentId = normalizeOptionalString(opts?.agentId ?? value.agentId);
  const sessionKeys = opts?.sessionKeys ?? [];
  const routing = {
    ...(agentId ? { agentId } : {}),
    sessionKeys,
    canReceive: sessionEventVisibility({ event, payload, agentId, sessionKeys }),
  };
  if (event === "question.requested") {
    const id = normalizeWebPushDisplayLabel(value.id) ?? "pending";
    const questionId = normalizeOptionalString(value.id);
    const body = "An agent has a question for you.";
    const questions = (Array.isArray(value.questions) ? value.questions : []).flatMap((question) =>
      isRecord(question) && typeof question.question === "string" ? [question.question] : [],
    );
    const questionText = questions.join("\n").trim();
    const sessionKey = normalizeOptionalString(value.sessionKey);
    const detail = sanitizeNotificationDetail(questions[0], QUESTION_DETAIL_MAX_LENGTH);
    return {
      category: "agent-question",
      title: "Agent question",
      body,
      identifiedBody: "Answer needed",
      labelsSession: true,
      attention: "question",
      tag: `openclaw-question-${id}`,
      ...(questionId ? { path: `ask/${encodeURIComponent(questionId)}` } : {}),
      requiredScopes: [READ_SCOPE, QUESTIONS_SCOPE],
      urgency: "normal",
      sessionScoped: true,
      ...routing,
      ...(detail ? { detail } : {}),
      // A short single question is its own gist; longer or several questions get one.
      ...(sessionKey &&
      questionText &&
      (questions.length > 1 || questionText.length > QUESTION_DETAIL_MAX_LENGTH)
        ? {
            summarySource: {
              kind: "agent-question",
              sessionKey,
              ...(agentId ? { agentId } : {}),
              question: questionText.slice(0, NOTIFICATION_SUMMARY_INPUT_MAX_LENGTH),
            },
          }
        : {}),
    };
  }
  if (
    event === "chat" &&
    value.state === "final" &&
    value.yielded !== true &&
    // Only an agent reply counts: a post addressed to people finalizes with no message, while a
    // queued reply whose text the session-message stream owns carries the run's replied fact.
    ((isRecord(value.message) && value.message.role === "assistant") ||
      opts?.notificationRun?.replied === true) &&
    !isTranscriptOnlyOpenClawAssistantMessage(value.message)
  ) {
    const sessionKey = normalizeOptionalString(value.sessionKey);
    // Only a registered agent run finishes; an injected message carries no run facts.
    const run = opts?.notificationRun;
    // Automation runs report through their own result and scheduled-task-failed alerts.
    // A hidden helper's answer goes to the agent that started it, not to a person.
    if (!run || run.automation || run.hiddenHelper) {
      return null;
    }
    const runId = normalizeWebPushDisplayLabel(value.runId) ?? "finished";
    const runAnchor = normalizeOptionalString(value.runId);
    const body = "An agent completed its response.";
    const reply = readChatMessageText(value.message);
    return {
      category: "agent-finished",
      title: "Agent finished",
      body,
      identifiedBody: "Reply ready",
      labelsSession: true,
      attention: "replied",
      ...(runAnchor ? { runAnchor } : {}),
      tag: `openclaw-agent-finished-${runId}`,
      requiredScopes: [READ_SCOPE],
      urgency: "normal",
      ...routing,
      sessionScoped: true,
      // The reply already reached that chat conversation; it gets no copy there.
      ...(run.replyOrigin ? { replyOrigin: run.replyOrigin } : {}),
      ...(sessionKey && reply
        ? {
            summarySource: {
              kind: "agent-finished",
              sessionKey,
              ...(agentId ? { agentId } : {}),
              reply,
            },
          }
        : {}),
    };
  }
  const automationResult = opts?.notificationAutomationResult;
  if (
    event === "cron" &&
    value.action === "finished" &&
    value.status === "ok" &&
    automationResult
  ) {
    const jobId = normalizeOptionalString(value.jobId);
    const runAnchor = normalizeOptionalString(value.runId);
    const conversation = automationResult.conversation;
    // A run that continued its session in place opens that session at the run.
    const inSession =
      automationResult.sessionKey !== undefined && sessionKeys[0] === automationResult.sessionKey;
    const conversationKeys = conversation ? [conversation.sessionKey] : undefined;
    return {
      category: "automation-result",
      title: "Automation result",
      identifiedTitle: automationResult.title,
      body: "An automation has a new result.",
      identifiedBody: "New result",
      detail: automationResult.text,
      detailOnly: true,
      // One notice per automation: a new result replaces the one before it.
      tag: `openclaw-automation-result-${normalizeWebPushDisplayLabel(jobId) ?? "result"}`,
      ...(conversation
        ? {}
        : inSession
          ? runAnchor
            ? { runAnchor }
            : {}
          : { path: automationRunPath(jobId, value) }),
      requiredScopes: [READ_SCOPE],
      urgency: "normal",
      ...(conversation && conversationKeys
        ? {
            agentId: conversation.agentId,
            sessionKeys: conversationKeys,
            canReceive: sessionEventVisibility({
              event,
              payload,
              agentId: conversation.agentId,
              sessionKeys: conversationKeys,
            }),
          }
        : routing),
    };
  }
  if (
    event === "cron" &&
    value.action === "finished" &&
    value.status === "error" &&
    !opts?.notificationFailureHeld
  ) {
    const job = isRecord(value.job) ? value.job : null;
    const jobId = normalizeOptionalString(value.jobId);
    const jobTag = normalizeWebPushDisplayLabel(jobId) ?? "failed";
    const jobName = normalizeWebPushDisplayLabel(job?.name);
    const body = "A scheduled task needs attention.";
    const conversation = opts?.notificationFailureConversation;
    const conversationKeys = conversation ? [conversation.sessionKey] : undefined;
    return {
      category: "scheduled-task-failed",
      title: "Scheduled task failed",
      // Without an agent, the automation names itself.
      ...(!agentId && jobName ? { identifiedTitle: jobName } : {}),
      body,
      identifiedBody:
        agentId && jobName
          ? `${jobName} failed and needs attention.`
          : jobName
            ? "Failed and needs attention."
            : body,
      tag: `openclaw-cron-failed-${jobTag}`,
      ...(conversation ? {} : { path: automationRunPath(jobId, value) }),
      requiredScopes: [READ_SCOPE],
      urgency: "high",
      ...(conversation && conversationKeys
        ? {
            agentId: conversation.agentId,
            sessionKeys: conversationKeys,
            canReceive: sessionEventVisibility({
              event,
              payload,
              agentId: conversation.agentId,
              sessionKeys: conversationKeys,
            }),
          }
        : routing),
    };
  }
  return null;
}

/** The Automations page at one automation's run, from a cron terminal's job and run. */
function automationRunPath(jobId: string | undefined, value: Record<string, unknown>): string {
  const query = new URLSearchParams();
  if (jobId) {
    query.set("job", jobId);
    const runId =
      normalizeOptionalString(value.runId) ??
      (typeof value.runAtMs === "number" &&
      Number.isSafeInteger(value.runAtMs) &&
      value.runAtMs >= 0
        ? createCronExecutionId(jobId, value.runAtMs)
        : undefined);
    if (runId) {
      query.set("run", runId);
    }
  }
  return `automations${query.size ? `?${query}` : ""}`;
}

/**
 * What an opted-in automation's finished run reports in its result notification: its title and
 * the result's first non-empty line. A run that failed, was skipped, replied with nothing, said
 * nothing changed, or belongs to an automation that did not opt in raises none; a failure keeps
 * its scheduled-task-failed alert.
 */
export function automationResultNotificationFacts(
  evt: CronEvent,
  job: CronJob | undefined,
  conversation?: NotificationAutomationResultFacts["conversation"],
): NotificationAutomationResultFacts | undefined {
  const result = job?.notifyOnResult === true ? automationResultText(evt) : undefined;
  if (!job || !result) {
    return undefined;
  }
  const command = job.payload.kind === "command";
  let text: string | undefined;
  for (const line of automationResultNotificationLines(result, command)) {
    // The result is the automation's output, not the assistant's: its links never reach a notice.
    text = sanitizeNotificationDetail(stripResultLinks(line), NOTIFICATION_PUSH_BODY_MAX);
    if (text) {
      break;
    }
  }
  if (!text) {
    return undefined;
  }
  let sessionKey: string | undefined;
  try {
    sessionKey = resolveCronSessionTargetSessionKey(job.sessionTarget);
  } catch {
    // A target the scheduler would refuse names no session to open; the run page still does.
  }
  return {
    title: normalizeWebPushDisplayLabel(automationTitle(job)) ?? "Automation",
    text,
    ...(sessionKey ? { sessionKey } : {}),
    ...(conversation ? { conversation } : {}),
  };
}

export type HumanMentionNotification = {
  id: string;
  recipientProfileId: string;
  sessionKey: string;
  agentId: string;
  senderLabel?: string;
  sessionTitle?: string;
  /** The mentioning message's stored excerpt. */
  excerpt?: string;
  prepare: () => Promise<void>;
  isCurrent: () => boolean;
};

/** Targets only the mentioned person; admin scope widens that person's session visibility. */
export function humanMentionNotificationIntent(
  mention: HumanMentionNotification,
): NotificationIntent {
  const senderLabel = normalizeWebPushDisplayLabel(mention.senderLabel) ?? "Someone";
  const sessionTitle = normalizeWebPushDisplayLabel(mention.sessionTitle);
  const id = createHash("sha256").update(mention.id).digest("base64url");
  const agentId = normalizeOptionalString(mention.agentId);
  const sessionKeys = [mention.sessionKey];
  const snippet = sanitizeNotificationDetail(mention.excerpt, 200);
  return {
    category: "human-mentioned",
    title: "Mention",
    body: "Someone mentioned you in a conversation.",
    ...(sessionTitle ? { identifiedTitle: sessionTitle } : {}),
    identifiedBody: `${senderLabel} mentioned you.`,
    tag: `openclaw-mention-${id}`,
    ...(agentId ? { agentId } : {}),
    sessionKeys,
    requiredScopes: [READ_SCOPE],
    visibilityScopes: [ADMIN_SCOPE],
    recipient: {
      profileId: mention.recipientProfileId,
      prepare: mention.prepare,
      isCurrent: mention.isCurrent,
    },
    urgency: "normal",
    canReceive: sessionEventVisibility({ event: "human-mentioned", agentId, sessionKeys }),
    ...(snippet ? { detail: `“${snippet}”` } : {}),
  };
}

/** Request or terminal copy for one approval; the caller supplies its visibility rule. */
export function approvalNotificationIntent(params: {
  approvalId: string;
  terminal: boolean;
  agentId?: string;
  sessionKey?: string;
  canReceive: NotificationIntent["canReceive"];
  /** The request's own text from `approvalRequestDetail`; terminal copy carries none. */
  detail?: string;
}): NotificationIntent & { path: string } {
  const title = `Approval ${params.terminal ? "updated" : "requested"}`;
  return {
    category: "approval-requested",
    title,
    // Terminal copy replaces the request in place and names no agent or session.
    ...(params.terminal
      ? { identifiedTitle: title }
      : { labelsSession: true, attention: "approval" as const }),
    body: params.terminal
      ? "This approval is no longer pending."
      : "Open OpenClaw to review this request.",
    identifiedBody: params.terminal ? "This approval is no longer pending." : "Approval needed",
    tag: `openclaw-approval-${params.approvalId}`,
    path: `approve/${encodeURIComponent(params.approvalId)}`,
    ...(params.agentId ? { agentId: params.agentId } : {}),
    sessionKeys: params.sessionKey ? [params.sessionKey] : [],
    requiredScopes: [APPROVALS_SCOPE, READ_SCOPE],
    urgency: "high",
    canReceive: params.canReceive,
    ...(params.detail && !params.terminal ? { detail: params.detail } : {}),
  };
}

/**
 * What an approval asks the person to approve, from its request: an exec command or a plugin
 * approval's title, after "Approve: ", because a bare command does not say a decision is needed.
 * Chat apps read Markdown, so `fenceCommand` puts the command in a code block there.
 */
export function approvalRequestDetail(
  request: unknown,
  options: { fenceCommand?: boolean } = {},
): string | undefined {
  const source = isRecord(request) ? request : undefined;
  const command = sanitizeNotificationDetail(
    normalizeOptionalString(source?.command),
    NOTIFICATION_DETAIL_MAX_LENGTH - APPROVE_PREFIX.length,
    true,
  );
  if (command) {
    return options.fenceCommand
      ? `Approve:\n${formatFencedCodeBlock(command)}`
      : `${APPROVE_PREFIX}${command}`;
  }
  const title = sanitizeNotificationDetail(
    normalizeOptionalString(source?.title),
    NOTIFICATION_DETAIL_MAX_LENGTH - APPROVE_PREFIX.length,
  );
  return title ? `${APPROVE_PREFIX}${title}` : undefined;
}

const APPROVE_PREFIX = "Approve: ";

/** The Access page, where join requests and member devices are decided. */
const ACCESS_PAGE_PATH = "access";

function openclawIdAttentionCopy(item: OwnerAttention): {
  category: NotificationCategory;
  title: string;
  identifiedBody: string;
  path: string;
} {
  const label = normalizeWebPushDisplayLabel;
  if (item.kind === "browser-request") {
    const name = label(item.name) ?? label(item.email);
    const email = name && name !== label(item.email) ? label(item.email) : undefined;
    const who = name ? `${name}${email ? ` (${email})` : ""}` : "A member";
    return {
      category: "approval-requested",
      title: "Browser sign-in waiting for approval",
      identifiedBody: `${who} is asking to sign in from ${label(item.browser) ?? "a new browser"}.`,
      path: "?openclawId=approve-browser",
    };
  }
  if (item.kind === "member-join") {
    const name = label(item.name) ?? "Someone";
    const email = label(item.email);
    return {
      category: "approval-requested",
      title: "Join request waiting for approval",
      identifiedBody: `${name}${email && email !== name ? ` (${email})` : ""} is asking to join.`,
      path: ACCESS_PAGE_PATH,
    };
  }
  if (item.kind === "node-join") {
    return {
      category: "approval-requested",
      title: "Node join request waiting for approval",
      identifiedBody: `${label(item.name) ?? "A node"} is asking to join as a node.`,
      path: ACCESS_PAGE_PATH,
    };
  }
  if (item.kind === "recovery-use") {
    return {
      category: "account-security",
      title: "Recovery kit used",
      identifiedBody: `${label(item.memberName) ?? "A member"} used a recovery kit to add ${label(item.deviceLabel) ?? "a browser"}.`,
      path: `${ACCESS_PAGE_PATH}?${new URLSearchParams({ member: item.accountId, device: item.peerKey })}`,
    };
  }
  return {
    category: "account-security",
    title: "OpenClaw ID remote access needs attention",
    identifiedBody:
      item.reason === "binding_superseded"
        ? "Newer keys are in use for this claw. Move to new keys on this claw's computer."
        : `Remote access is off: a key file ${item.reason === "key_mismatch" ? "doesn't match" : "is missing"}. Move to new keys on this claw's computer.`,
    path: "?openclawId=move-keys",
  };
}

/**
 * Alerts the claw's owners to a new owner Inbox row. A browser receives it as one of the
 * claw's OpenClaw ID owner devices; a person, in their chat apps, as the profile linked to
 * the claw's owner account. Deciding stays on an owner device, so the alert requires no scope.
 */
export function openclawIdAttentionIntent(params: {
  item: OwnerAttention;
  /** The profile linked to the claw's owner account when the alert was raised. */
  ownerProfileId: string | undefined;
  /** False once the claw's owner account is no longer the one the profile was read for. */
  isOwnerCurrent: () => boolean;
  /** False once OpenClaw ID is off or the row is no longer listed. */
  isCurrent: () => boolean;
}): NotificationIntent {
  const { item, ownerProfileId } = params;
  const copy = openclawIdAttentionCopy(item);
  const id = createHash("sha256").update(item.id).digest("base64url");
  return {
    category: copy.category,
    title: copy.title,
    identifiedTitle: "OpenClaw ID",
    body:
      copy.category === "approval-requested"
        ? "OpenClaw ID needs your approval."
        : "OpenClaw ID needs your attention.",
    identifiedBody: copy.identifiedBody,
    tag: `openclaw-id-${item.kind}-${id}`,
    path: copy.path,
    accountWide: true,
    sessionKeys: [],
    requiredScopes: [],
    urgency: "high",
    canReceive: ({ client }) => {
      if (!params.isCurrent()) {
        return false;
      }
      if (client.connect.device) {
        return client.internal?.openclawIdPrincipal?.kind === "owner";
      }
      return (
        ownerProfileId !== undefined &&
        client.preparedSessionProfile?.profileId === ownerProfileId &&
        params.isOwnerCurrent()
      );
    },
  };
}

/** Recipient-visible labels a destination reads from its authority snapshot. */
export type NotificationLabels = {
  /** The authorized session's explicit label, for `labelsSession` intents. */
  sessionLabel?: string;
  /** The intent agent's sanitized display name, or its id when it has none. */
  agentName?: string;
  /** The intent agent is the Gateway's default agent, which attention copy leaves unnamed. */
  agentIsDefault?: boolean;
};

/**
 * Rendered copy. `subtitle` names an agent other than the default one; a transport with a
 * subtitle line shows it there, and `foldNotificationSubtitle` puts it in the title elsewhere.
 */
export type NotificationCopy = { title: string; body: string; subtitle?: string };

/**
 * Renders intent copy at one detail level. `private` keeps the generic title and body. Above
 * it, an `attention` intent is titled by its session alone, with an agent other than the
 * default one as the subtitle; without a session label the agent's display name is the title.
 * Its body is the content alone: one short line at `identified`, and at `detailed` the
 * summary, question or approval itself. Any other title is the session label, else the
 * intent's `identifiedTitle`, else the agent's display name. At `detailed`, a generated
 * `summary` replaces the identified body; otherwise the intent's `detail` follows it on its own line.
 */
export function renderNotificationCopy(
  intent: NotificationIntent,
  detailLevel: NotificationDetailLevel,
  labels: NotificationLabels = {},
  summary?: string,
): NotificationCopy {
  if (detailLevel === "private") {
    return { title: intent.title, body: intent.body };
  }
  const sessionLabel = intent.labelsSession ? labels.sessionLabel : undefined;
  if (intent.attention) {
    const guestAgent = labels.agentIsDefault ? undefined : labels.agentName;
    return {
      title: sessionLabel ?? labels.agentName ?? intent.title,
      ...(sessionLabel && guestAgent ? { subtitle: guestAgent } : {}),
      body:
        detailLevel === "detailed"
          ? (summary ?? intent.detail ?? intent.identifiedBody)
          : intent.identifiedBody,
    };
  }
  const body = detailLevel === "detailed" && summary ? summary : intent.identifiedBody;
  return {
    title: sessionLabel ?? intent.identifiedTitle ?? labels.agentName ?? intent.title,
    body:
      detailLevel === "detailed" && !summary && intent.detail
        ? intent.detailOnly
          ? intent.detail
          : `${body}\n${intent.detail}`
        : body,
  };
}

/** Copy for a phone or desktop notification: the body cut to what a lock screen shows. */
export function renderPushNotificationCopy(
  ...params: Parameters<typeof renderNotificationCopy>
): NotificationCopy {
  const copy = renderNotificationCopy(...params);
  return { ...copy, body: truncateGraphemes(copy.body, NOTIFICATION_PUSH_BODY_MAX) };
}

/** Copy for a transport without a subtitle line: the agent follows the session in the title. */
export function foldNotificationSubtitle(copy: NotificationCopy): { title: string; body: string } {
  return {
    title: copy.subtitle ? `${copy.title} · ${copy.subtitle}` : copy.title,
    body: copy.body,
  };
}
