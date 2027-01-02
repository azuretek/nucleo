import { normalizeChannelDmPolicy } from "openclaw/plugin-sdk/channel-config-helpers";
import {
  buildMentionRegexes,
  formatMediaPlaceholderText,
  filterChannelInboundQuoteContext,
  formatInboundEnvelope,
  buildOwnerAudienceNotice,
  formatInboundFromLabel,
  logInboundDrop,
  matchesMentionPatterns,
  resolveEnvelopeFormatOptions,
  resolveInboundAddressing,
  resolveInboundMentionDecision,
  resolveInboundSupplementalSenderAllowed,
  toInboundMediaFactsWithMetadata,
  type BuildChannelInboundEventContextParams,
  type BuiltChannelInboundEventContext,
  type ChannelInboundMediaInput,
  type MediaPlaceholderTextFact,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  defineStableChannelIngressIdentity,
  type ChannelIngressContextBinding,
  type ChannelIngressIdentityDescriptor,
  type ResolvedChannelMessageIngress,
} from "openclaw/plugin-sdk/channel-ingress-runtime";
import { resolveChannelGroupPolicy } from "openclaw/plugin-sdk/channel-policy";
import { hasControlCommand } from "openclaw/plugin-sdk/command-auth-native";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveChannelContextVisibilityMode } from "openclaw/plugin-sdk/context-visibility-runtime";
import type { ConfiguredBindingRouteResult } from "openclaw/plugin-sdk/conversation-runtime";
import { createChannelHistoryWindow, type HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import {
  normalizeAgentId,
  resolveAgentRoute,
  resolveOwnerAgentRoute,
} from "openclaw/plugin-sdk/routing";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { normalizeOptionalString, uniqueStrings } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveIMessageDirectChatService } from "../chat-context.js";
import { resolveIMessageConversationRoute } from "../conversation-route.js";
import { resolveIMessageGroupSystemPrompt } from "../group-policy.js";
import { isKnownFromMeIMessageTarget, rememberIMessageReplyCache } from "../monitor-reply-cache.js";
import { getIMessageRuntime } from "../runtime.js";
import {
  formatIMessageChatTarget,
  isAllowedIMessageReplyContextSender,
  normalizeIMessageHandle,
  parseIMessageAllowTarget,
  type IMessageService,
} from "../targets.js";
import type { IMessageDmHistoryContext } from "./dm-history.js";
import type { SentMessageCache } from "./echo-cache.js";
import { resolveIMessageInboundMentionPolicy } from "./mention-policy.js";
import {
  DEFAULT_IMESSAGE_SELF_CHAT_SERVICES,
  isIMessageInboundServiceAllowed,
  normalizeIMessageInboundService,
} from "./message-service.js";
import {
  type IMessageReactionContext,
  resolveIMessageReactionContext,
} from "./reaction-context.js";
import { detectReflectedContent } from "./reflection-guard.js";
import type { SelfChatCache } from "./self-chat-cache.js";
import type { MonitorIMessageOpts, IMessagePayload } from "./types.js";

type IMessageReactionNotificationMode = "off" | "own" | "all";

type IMessageReplyContext = {
  id?: string;
  body: string;
  sender?: string;
};

type IMessageEchoCache = {
  has: (...args: Parameters<SentMessageCache["has"]>) => boolean | Promise<boolean>;
};

const normalizeNonEmpty = (value: string) => value.trim() || null;

const imessageConversationIdentityKinds = new Set([
  "plugin:imessage-chat-id",
  "plugin:imessage-chat-guid",
  "plugin:imessage-chat-identifier",
]);

const matchIMessageIngressEntry: NonNullable<ChannelIngressIdentityDescriptor["matchEntry"]> = ({
  entry,
  context,
}) => {
  if (imessageConversationIdentityKinds.has(entry.kind) && context !== "group") {
    return false;
  }
  return undefined;
};

// Shared by the runtime group gate below and the startup allowlist warning in
// monitor-provider.ts so the warning only fires when the gate would actually
// drop every group message.
export function mergeIMessageGroupAllowFromWithLegacyChatTargets(params: {
  groupAllowFrom: string[];
  allowFrom: string[];
  allowLegacyConversationTargets?: boolean;
}): string[] {
  if (params.groupAllowFrom.length > 0 || !params.allowLegacyConversationTargets) {
    return params.groupAllowFrom;
  }
  const legacyChatTargets = params.allowFrom.filter((entry) => {
    const parsed = parseIMessageAllowTarget(entry);
    return (
      parsed.kind === "chat_id" || parsed.kind === "chat_guid" || parsed.kind === "chat_identifier"
    );
  });
  if (legacyChatTargets.length === 0) {
    return params.groupAllowFrom;
  }
  return uniqueStrings([...params.groupAllowFrom, ...legacyChatTargets]);
}

const imessageIngressIdentity = defineStableChannelIngressIdentity({
  key: "imessage-sender",
  normalizeEntry: normalizeIMessageHandleEntry,
  normalizeSubject: normalizeIMessageHandle,
  sensitivity: "pii",
  matchEntry: matchIMessageIngressEntry,
  aliases: (
    [
      ["imessage-chat-id", "plugin:imessage-chat-id", normalizeIMessageChatIdEntry],
      ["imessage-chat-guid", "plugin:imessage-chat-guid", normalizeIMessageChatGuidEntry],
      [
        "imessage-chat-identifier",
        "plugin:imessage-chat-identifier",
        normalizeIMessageChatIdentifierEntry,
      ],
    ] as const
  ).map(([key, kind, normalizeEntry]) => ({
    key,
    kind,
    normalizeEntry,
    normalizeSubject: normalizeNonEmpty,
    sensitivity: "pii",
  })),
  resolveEntryId: ({ entryIndex }) => `imessage-entry-${entryIndex + 1}`,
});

function normalizeIMessageHandleEntry(entry: string): string | null {
  const parsed = parseIMessageAllowTarget(entry.trim());
  return parsed.kind === "handle" ? normalizeIMessageHandle(parsed.handle) : null;
}

function normalizeIMessageChatIdEntry(entry: string): string | null {
  const parsed = parseIMessageAllowTarget(entry.trim());
  return parsed.kind === "chat_id" ? String(parsed.chatId) : null;
}

function normalizeIMessageChatGuidEntry(entry: string): string | null {
  const parsed = parseIMessageAllowTarget(entry.trim());
  return parsed.kind === "chat_guid" ? parsed.chatGuid.trim() || null : null;
}

function normalizeIMessageChatIdentifierEntry(entry: string): string | null {
  const parsed = parseIMessageAllowTarget(entry.trim());
  return parsed.kind === "chat_identifier" ? parsed.chatIdentifier.trim() || null : null;
}

function normalizeReplyField(value: unknown): string | undefined {
  return typeof value === "number" ? String(value) : normalizeOptionalString(value);
}

function classifyIMessageSelfChat(
  message: IMessagePayload,
  isGroup: boolean,
  senderNormalized: string,
) {
  const chatIdentifier = normalizeIMessageHandle(message.chat_identifier ?? "") || undefined;
  const destination = normalizeIMessageHandle(message.destination_caller_id ?? "") || undefined;
  const matchesThread = !isGroup && chatIdentifier != null && senderNormalized === chatIdentifier;
  // A missing destination is ambiguous: ordinary DM rows can also match their sender.
  return {
    isSelfChat: matchesThread && destination != null && destination === senderNormalized,
    isAmbiguousSelfThread: matchesThread && destination == null,
  };
}

export function rememberIMessageSkippedFromMeForSelfChatDedupe(params: {
  accountId: string;
  message: IMessagePayload;
  bodyText: string;
  selfChatCache?: SelfChatCache;
}): void {
  if (params.message.is_from_me !== true) {
    return;
  }
  const sender = params.message.sender?.trim();
  if (!sender) {
    return;
  }
  const chatId = params.message.chat_id ?? undefined;
  const isGroup = Boolean(params.message.is_group);
  const createdAt = params.message.created_at ? Date.parse(params.message.created_at) : undefined;
  const lookup = {
    accountId: params.accountId,
    isGroup,
    chatId,
    sender,
    text: params.bodyText.trim(),
    createdAt,
  };
  const { isSelfChat, isAmbiguousSelfThread } = classifyIMessageSelfChat(
    params.message,
    isGroup,
    normalizeIMessageHandle(sender),
  );
  if (isSelfChat) {
    params.selfChatCache?.remember({ ...lookup, allowCreatedAtSkew: true });
  } else if (isAmbiguousSelfThread) {
    params.selfChatCache?.remember(lookup);
  }
}

async function hasIMessageEchoMatch(params: {
  echoCache: IMessageEchoCache;
  scope: readonly string[];
  text?: string;
  media?: MediaPlaceholderTextFact;
  messageIds: string[];
  skipIdShortCircuit?: boolean;
  includePendingText?: boolean;
}): Promise<boolean> {
  // Outbound sends persist echo scopes keyed by whichever target shape was
  // used (chat_id, chat_guid, chat_identifier, or imessage:<handle>). Inbound
  // messages from chat.db typically carry chat_id + chat_guid + chat_identifier
  // for groups and just sender for DMs, so the same conversation can be
  // echo-cached under one shape and re-encountered under another. Probe every
  // candidate scope so a chat_guid-keyed send isn't surfaced back to the agent
  // as a fresh inbound when chat.db only annotates it with chat_id (or
  // vice-versa).
  for (const scope of params.scope) {
    for (const messageId of params.messageIds) {
      if (await params.echoCache.has(scope, { messageId })) {
        return true;
      }
    }
    const fallbackMessageId = params.messageIds[0];
    if (!params.text && !params.media && !fallbackMessageId) {
      continue;
    }
    if (
      await params.echoCache.has(
        scope,
        { text: params.text, media: params.media, messageId: fallbackMessageId },
        {
          skipIdShortCircuit: params.skipIdShortCircuit,
          includePendingText: params.includePendingText,
        },
      )
    ) {
      return true;
    }
  }
  return false;
}

type IMessageInboundDispatchDecision = {
  kind: "dispatch";
  // Set for the owner's own message in another chat, routed by a match.from "owner" binding.
  ownerCommand?: true;
  ownerHandle?: string;
  resolveChannelIngress: (
    contextBinding: ChannelIngressContextBinding,
  ) => Promise<ResolvedChannelMessageIngress>;
  isGroup: boolean;
  chatId?: number;
  chatGuid?: string;
  chatIdentifier?: string;
  groupId?: string;
  historyKey?: string;
  sender: string;
  senderNormalized: string;
  service?: string;
  route: ReturnType<typeof resolveAgentRoute>;
  bindingResolution: ConfiguredBindingRouteResult["bindingResolution"];
  bodyText: string;
  agentBodyText?: string;
  createdAt?: number;
  replyContext: IMessageReplyContext | null;
  effectiveWasMentioned: boolean;
  groupRequireMention: boolean;
  commandAuthorized: boolean;
  hasControlCommand: boolean;
  // Forwarded as ctxPayload.GroupSystemPrompt for group messages. Resolved
  // from `channels.imessage.groups.<chat_id>.systemPrompt` (or the `"*"`
  // wildcard) at gate time. Always undefined for DMs.
  groupSystemPrompt?: string;
};

type IMessageInboundReactionDecision = {
  kind: "reaction";
  isGroup: boolean;
  chatId?: number;
  chatGuid?: string;
  chatIdentifier?: string;
  sender: string;
  senderNormalized: string;
  service?: string;
  route: ReturnType<typeof resolveAgentRoute>;
  reaction: IMessageReactionContext;
  text: string;
  contextKey: string;
};

type IMessageInboundDecision =
  | { kind: "drop"; reason: string }
  | { kind: "pairing"; senderId: string }
  | IMessageInboundReactionDecision
  | IMessageInboundDispatchDecision;

export async function resolveIMessageInboundDecision(params: {
  cfg: OpenClawConfig;
  accountId: string;
  message: IMessagePayload;
  opts?: Pick<MonitorIMessageOpts, "requireMention">;
  messageText: string;
  bodyText: string;
  mediaFacts?: readonly MediaPlaceholderTextFact[];
  allowFrom: string[];
  groupAllowFrom: string[];
  allowLegacyConversationAllowFromForGroup?: boolean;
  groupPolicy: string;
  dmPolicy: string;
  readStoreAllowFrom: () => Promise<string[]>;
  historyLimit: number;
  groupHistories: Map<string, HistoryEntry[]>;
  echoCache?: IMessageEchoCache;
  selfChatCache?: SelfChatCache;
  reactionNotifications?: IMessageReactionNotificationMode;
  inboundServices?: readonly string[];
  selfChat?: {
    agentId: string;
    inboundServices?: readonly string[];
    addressing?: ReturnType<typeof resolveAgentRoute>["addressing"];
  };
  requireBinding?: boolean;
}): Promise<IMessageInboundDecision> {
  const ownerCommand = await resolveIMessageOwnerMessageInOtherChat(params);
  if (ownerCommand) {
    return ownerCommand;
  }
  const senderRaw = params.message.sender ?? "";
  const sender = senderRaw.trim();
  if (!sender) {
    return { kind: "drop", reason: "missing sender" };
  }
  const senderNormalized = normalizeIMessageHandle(sender);
  const chatId = params.message.chat_id ?? undefined;
  const chatGuid = params.message.chat_guid ?? undefined;
  const chatIdentifier = params.message.chat_identifier ?? undefined;
  const createdAt = params.message.created_at ? Date.parse(params.message.created_at) : undefined;
  const messageText = params.messageText.trim();
  const bodyText = params.bodyText.trim();
  const mediaFacts = params.mediaFacts ?? [];
  const reactionContext = resolveIMessageReactionContext(params.message, bodyText || messageText);

  const groupIdCandidate = chatId !== undefined ? String(chatId) : undefined;
  const groupAllowFromWithLegacyChatTargets = mergeIMessageGroupAllowFromWithLegacyChatTargets({
    groupAllowFrom: params.groupAllowFrom,
    allowFrom: params.allowFrom,
    allowLegacyConversationTargets: params.allowLegacyConversationAllowFromForGroup,
  });
  const groupListPolicy = groupIdCandidate
    ? resolveChannelGroupPolicy({
        cfg: params.cfg,
        channel: "imessage",
        accountId: params.accountId,
        groupId: groupIdCandidate,
        hasGroupAllowFrom: groupAllowFromWithLegacyChatTargets.length > 0,
      })
    : {
        allowlistEnabled: false,
        allowed: true,
        groupConfig: undefined,
        defaultConfig: undefined,
      };

  // If the owner explicitly configures a chat_id under imessage.groups, treat that thread as a
  // "group" for permission gating + session isolation, even when is_group=false.
  const treatAsGroupByConfig = Boolean(
    groupIdCandidate && groupListPolicy.allowlistEnabled && groupListPolicy.groupConfig,
  );
  const isGroup = Boolean(params.message.is_group) || treatAsGroupByConfig;
  const selfChatLookup = {
    accountId: params.accountId,
    isGroup,
    chatId,
    sender,
    text: bodyText,
    createdAt,
  };
  const { isSelfChat, isAmbiguousSelfThread } = classifyIMessageSelfChat(
    params.message,
    isGroup,
    senderNormalized,
  );
  const ownerSelfChat = isSelfChat ? params.selfChat : undefined;
  const allowedServices = ownerSelfChat
    ? (ownerSelfChat.inboundServices ?? DEFAULT_IMESSAGE_SELF_CHAT_SERVICES)
    : params.inboundServices;
  if (!isIMessageInboundServiceAllowed(allowedServices, params.message.service)) {
    return { kind: "drop", reason: "service not allowed" };
  }
  if (ownerSelfChat && !params.message.is_from_me) {
    return { kind: "drop", reason: "self-chat reflection" };
  }
  let skipSelfChatHasCheck = false;
  const inboundMessageIds = uniqueStrings(
    [
      params.message.id != null ? String(params.message.id) : undefined,
      normalizeReplyField(params.message.guid),
    ].filter((value): value is string => Boolean(value)),
  );
  const inboundMessageId = inboundMessageIds[0];
  const hasInboundGuid = Boolean(normalizeReplyField(params.message.guid));
  // Outbound sends persist one target shape; inbound rows must probe every
  // equivalent shape so a GUID-keyed send also matches a chat_id-bearing echo.
  const echoScope: string[] = [];
  // Only self-chats need direct chat_id echo lookup; ordinary DMs keep handle scopes.
  const chatIdScope = formatIMessageChatTarget(chatId);
  if (chatIdScope && (isGroup || isSelfChat)) {
    echoScope.push(`${params.accountId}:${chatIdScope}`);
  }
  if (!isGroup) {
    echoScope.push(`${params.accountId}:imessage:${sender}`);
  }
  if (chatGuid) {
    echoScope.push(`${params.accountId}:chat_guid:${chatGuid}`);
  }
  if (chatIdentifier) {
    echoScope.push(`${params.accountId}:chat_identifier:${chatIdentifier}`);
  }

  if (params.message.is_from_me) {
    if (isAmbiguousSelfThread) {
      params.selfChatCache?.remember(selfChatLookup);
    }
    if (isSelfChat) {
      params.selfChatCache?.remember({ ...selfChatLookup, allowCreatedAtSkew: true });
      if (
        params.echoCache &&
        (bodyText || inboundMessageId || mediaFacts.length > 0) &&
        (await hasIMessageEchoMatch({
          echoCache: params.echoCache,
          scope: echoScope,
          text: bodyText || undefined,
          media: mediaFacts[0],
          messageIds: inboundMessageIds,
          skipIdShortCircuit: !hasInboundGuid,
          includePendingText: true,
        }))
      ) {
        return { kind: "drop", reason: "agent echo in self-chat" };
      }
      skipSelfChatHasCheck = true;
    } else {
      return { kind: "drop", reason: "from me" };
    }
  }
  if (isGroup && !chatId) {
    return { kind: "drop", reason: "group without chat_id" };
  }

  const groupId = isGroup ? groupIdCandidate : undefined;
  const hasControlCommandInMessage = hasControlCommand(messageText, params.cfg);
  const groupAllowFromForAccess = isGroup
    ? groupAllowFromWithLegacyChatTargets
    : params.groupAllowFrom;
  const resolveConversationRoute = async () =>
    ownerSelfChat
      ? {
          route: {
            ...resolveAgentRoute({
              cfg: { session: params.cfg.session },
              channel: "imessage",
              accountId: params.accountId,
              peer: { kind: "direct" as const, id: senderNormalized },
              defaultAgentId: ownerSelfChat.agentId,
            }),
            // The self-chat route has no binding, so its addressing comes from selfChat.
            ...(ownerSelfChat.addressing ? { addressing: ownerSelfChat.addressing } : {}),
          },
          bindingResolution: null,
        }
      : await resolveIMessageConversationRoute({
          cfg: params.cfg,
          accountId: params.accountId,
          isGroup,
          peerId: isGroup ? String(chatId ?? "unknown") : senderNormalized,
          sender,
          chatId,
          requireBinding: params.requireBinding,
        });
  // Without requireBinding or selfChat the route resolves before admission, as upstream does.
  const admitBeforeRouting = params.requireBinding === true || params.selfChat !== undefined;
  const routeBeforeAdmission = admitBeforeRouting ? undefined : await resolveConversationRoute();
  let storeAllowFrom: Promise<string[]> | undefined;
  const ingressResolver = getIMessageRuntime().channel.inbound.ingress.createResolver({
    channelId: "imessage",
    accountId: params.accountId,
    identity: imessageIngressIdentity,
    cfg: params.cfg,
    readStoreAllowFrom: () => (storeAllowFrom ??= params.readStoreAllowFrom()),
  });
  const resolveChannelIngress = (contextBinding?: ChannelIngressContextBinding) =>
    ingressResolver.message({
      subject: {
        stableId: sender,
        aliases: {
          ...(chatId != null ? { "imessage-chat-id": String(chatId) } : {}),
          ...(chatGuid ? { "imessage-chat-guid": chatGuid } : {}),
          ...(chatIdentifier ? { "imessage-chat-identifier": chatIdentifier } : {}),
        },
      },
      conversation: {
        kind: isGroup ? "group" : "direct",
        id: chatId != null ? String(chatId) : sender,
      },
      contextBinding,
      dmPolicy: normalizeChannelDmPolicy(params.dmPolicy) ?? "pairing",
      groupPolicy:
        params.groupPolicy === "open" || params.groupPolicy === "disabled"
          ? params.groupPolicy
          : "allowlist",
      policy: { groupAllowFromFallbackToAllowFrom: false },
      allowFrom: params.allowFrom,
      groupAllowFrom: groupAllowFromForAccess,
      command: {
        allowTextCommands: isGroup,
        hasControlCommand: hasControlCommandInMessage,
        directGroupAllowFrom: "effective",
      },
    });
  const accessDecision = await resolveChannelIngress();
  const { commandAccess, senderAccess } = accessDecision;
  const effectiveGroupAllowFrom = senderAccess.effectiveGroupAllowFrom;

  if (senderAccess.decision !== "allow") {
    if (isGroup) {
      if (senderAccess.reasonCode === "group_policy_disabled") {
        logVerbose("Blocked iMessage group message (groupPolicy: disabled)");
        return { kind: "drop", reason: "groupPolicy disabled" };
      }
      if (senderAccess.reasonCode === "group_policy_empty_allowlist") {
        logVerbose("Blocked iMessage group message (groupPolicy: allowlist, no groupAllowFrom)");
        return { kind: "drop", reason: "groupPolicy allowlist (empty groupAllowFrom)" };
      }
      if (senderAccess.reasonCode === "group_policy_not_allowlisted") {
        logVerbose(`Blocked iMessage sender ${sender} (not in groupAllowFrom)`);
        return { kind: "drop", reason: "not in groupAllowFrom" };
      }
      logVerbose(`Blocked iMessage group message (${senderAccess.reasonCode})`);
      return { kind: "drop", reason: senderAccess.reasonCode };
    }
    if (senderAccess.reasonCode === "dm_policy_disabled") {
      return { kind: "drop", reason: "dmPolicy disabled" };
    }
    if (senderAccess.decision === "pairing") {
      return { kind: "pairing", senderId: senderNormalized };
    }
    logVerbose(`Blocked iMessage sender ${sender} (dmPolicy=${params.dmPolicy})`);
    return { kind: "drop", reason: "dmPolicy blocked" };
  }

  if (isGroup && groupListPolicy.allowlistEnabled && !groupListPolicy.allowed) {
    logVerbose(`imessage: skipping group message (${groupId ?? "unknown"}) not in allowlist`);
    return { kind: "drop", reason: "group id not in allowlist" };
  }

  const conversationRoute = routeBeforeAdmission ?? (await resolveConversationRoute());
  if (!conversationRoute) {
    logVerbose(`imessage: dropping message from ${sender}: no binding`);
    return { kind: "drop", reason: "no binding" };
  }
  const { route, bindingResolution } = conversationRoute;
  if (
    !ownerSelfChat &&
    params.selfChat &&
    route.agentId === normalizeAgentId(params.selfChat.agentId)
  ) {
    return { kind: "drop", reason: "owner agent reserved for self-chat" };
  }

  if (reactionContext) {
    const notificationMode = params.reactionNotifications ?? "own";
    if (notificationMode === "off") {
      return { kind: "drop", reason: "reaction notifications disabled" };
    }
    const targetGuid = reactionContext.targetGuid;
    const targetGuids = reactionContext.targetGuids ?? (targetGuid ? [targetGuid] : []);
    const targetIsOwn = Boolean(
      targetGuid &&
      ((params.echoCache &&
        (await hasIMessageEchoMatch({
          echoCache: params.echoCache,
          scope: echoScope,
          messageIds: targetGuids,
        }))) ||
        (await isKnownFromMeIMessageTarget({
          messageIds: targetGuids,
          accountId: params.accountId,
          chatId,
          chatGuid,
          chatIdentifier,
        }))),
    );
    if (notificationMode === "own" && !targetIsOwn) {
      return { kind: "drop", reason: "reaction target not sent by agent" };
    }
    const target = targetGuid
      ? `msg ${targetGuid}`
      : reactionContext.targetText
        ? `message "${truncateUtf16Safe(reactionContext.targetText, 80)}"`
        : "a message";
    const text = `iMessage reaction ${reactionContext.action}: ${reactionContext.emoji} by ${senderNormalized} on ${target}`;
    const reactionKey = [
      "imessage",
      "reaction",
      reactionContext.action,
      chatId ?? chatGuid ?? chatIdentifier ?? senderNormalized,
      targetGuid ?? reactionContext.targetText ?? "unknown",
      senderNormalized,
      reactionContext.emoji,
    ].join(":");
    return {
      kind: "reaction",
      isGroup,
      chatId,
      chatGuid,
      chatIdentifier,
      sender,
      senderNormalized,
      service: normalizeIMessageInboundService(params.message.service),
      route,
      reaction: reactionContext,
      text,
      contextKey: reactionKey,
    };
  }
  const mentionRegexes = buildMentionRegexes(params.cfg, route.agentId);
  if (!bodyText && mediaFacts.length === 0) {
    return { kind: "drop", reason: "empty body" };
  }

  const selfChatHit = skipSelfChatHasCheck
    ? false
    : params.selfChatCache?.has({
        ...selfChatLookup,
        text: bodyText,
      });
  if (selfChatHit) {
    logVerbose("imessage: dropping self-chat reflected duplicate");
    return { kind: "drop", reason: "self-chat echo" };
  }

  // Scope by conversation so same text in different chats is not conflated.
  if (params.echoCache && (messageText || inboundMessageId || mediaFacts.length > 0)) {
    if (
      await hasIMessageEchoMatch({
        echoCache: params.echoCache,
        scope: echoScope,
        text: bodyText || undefined,
        media: mediaFacts[0],
        messageIds: inboundMessageIds,
        includePendingText: isSelfChat,
      })
    ) {
      logVerbose(
        `imessage: skipping echo message${inboundMessageId ? ` id=${inboundMessageId}` : ""}`,
      );
      return { kind: "drop", reason: "echo" };
    }
  }

  // Reflection guard: drop inbound messages that contain assistant-internal
  // metadata markers. These indicate outbound content was reflected back as
  // inbound, which causes recursive echo amplification.
  const reflection = detectReflectedContent(messageText);
  if (reflection.isReflection) {
    logVerbose(
      `imessage: dropping reflected assistant content (markers: ${reflection.matchedLabels.join(", ")})`,
    );
    return { kind: "drop", reason: "reflected assistant content" };
  }

  const replyBody = normalizeReplyField(params.message.reply_to_text);
  const replyContext = replyBody
    ? {
        body: replyBody,
        id:
          normalizeReplyField(params.message.thread_originator_guid) ??
          normalizeReplyField(params.message.reply_to_guid),
        sender: normalizeReplyField(params.message.reply_to_sender),
      }
    : null;
  const contextVisibilityMode = resolveChannelContextVisibilityMode({
    cfg: params.cfg,
    channel: "imessage",
    accountId: params.accountId,
  });
  const replyContextAllowFrom = uniqueStrings([
    ...groupAllowFromForAccess,
    ...effectiveGroupAllowFrom,
  ]);
  const replySenderAllowed = resolveInboundSupplementalSenderAllowed({
    isGroup,
    groupPolicy: replyContextAllowFrom.length === 0 ? "open" : "allowlist",
    allowFrom: replyContextAllowFrom,
    isSenderAllowed: (allowFrom) =>
      replyContext?.sender
        ? isAllowedIMessageReplyContextSender({
            allowFrom: [...allowFrom],
            sender: replyContext.sender,
            chatId,
            chatGuid,
            chatIdentifier,
          })
        : false,
  });
  const visibleReply = filterChannelInboundQuoteContext(
    contextVisibilityMode,
    replyContext
      ? {
          id: replyContext.id,
          body: replyContext.body,
          sender: replyContext.sender,
          senderAllowed: replySenderAllowed,
        }
      : undefined,
  );
  const filteredReplyContext = visibleReply
    ? {
        id: visibleReply.id,
        body: visibleReply.body ?? "",
        sender: visibleReply.sender,
      }
    : null;
  if (replyContext && !filteredReplyContext && isGroup) {
    logVerbose(
      `imessage: drop reply context (mode=${contextVisibilityMode}, sender_allowed=${replySenderAllowed ? "yes" : "no"})`,
    );
  }
  const historyKey = isGroup
    ? String(chatId ?? chatGuid ?? chatIdentifier ?? "unknown")
    : undefined;

  const mentioned = isGroup ? matchesMentionPatterns(messageText, mentionRegexes) : true;
  const { requireMention, implicitMentionKinds, enforceMentionRequirement } =
    await resolveIMessageInboundMentionPolicy({
      cfg: params.cfg,
      accountId: params.accountId,
      groupId,
      isGroup,
      message: params.message,
      requireMentionOverride: params.opts?.requireMention,
    });
  // An explicit bot-thread requirement remains enforced when patterns are disabled.
  const canDetectMention = mentionRegexes.length > 0 || enforceMentionRequirement;

  const commandAuthorized = commandAccess.authorized;
  if (commandAccess.shouldBlockControlCommand) {
    logInboundDrop({
      log: logVerbose,
      channel: "imessage",
      reason: "control command (unauthorized)",
      target: sender,
    });
    return { kind: "drop", reason: "control command (unauthorized)" };
  }

  const mentionDecision = resolveInboundMentionDecision({
    facts: {
      canDetectMention,
      wasMentioned: mentioned,
      hasAnyMention: false,
      implicitMentionKinds,
    },
    policy: {
      isGroup,
      requireMention,
      allowTextCommands: true,
      hasControlCommand: hasControlCommandInMessage,
      commandAuthorized,
    },
  });
  const effectiveWasMentioned = mentionDecision.effectiveWasMentioned;
  if (isGroup && requireMention && canDetectMention && mentionDecision.shouldSkip) {
    logVerbose(`imessage: skipping group message (no mention)`);
    createChannelHistoryWindow({ historyMap: params.groupHistories }).record({
      historyKey: historyKey ?? "",
      limit: params.historyLimit,
      entry: historyKey
        ? {
            sender: senderNormalized,
            body: [bodyText, formatMediaPlaceholderText(mediaFacts)].filter(Boolean).join("\n"),
            timestamp: createdAt,
            messageId: params.message.id ? String(params.message.id) : undefined,
          }
        : null,
    });
    return { kind: "drop", reason: "no mention" };
  }
  const addressing = resolveInboundAddressing({
    policy: route.addressing,
    body: bodyText,
    wasMentioned: isGroup && effectiveWasMentioned,
    mentionRegexes,
  });
  if (!addressing.addressed) {
    logVerbose("imessage: skipping message that does not address the agent");
    return { kind: "drop", reason: "not addressed" };
  }

  // Per-chat_id `systemPrompt` wins; fall back to the `groups["*"]` wildcard
  // ONLY when the matched group does not define the key at all. If the matched
  // group sets `systemPrompt: ""` the wildcard is suppressed (no prompt is
  // applied to that specific group). Mirrors the resolution semantic in
  // `extensions/whatsapp/src/system-prompt.ts`.
  const groupSystemPrompt = isGroup
    ? resolveIMessageGroupSystemPrompt({
        groupConfig: groupListPolicy.groupConfig,
        defaultConfig: groupListPolicy.defaultConfig,
      })
    : undefined;

  return {
    kind: "dispatch",
    resolveChannelIngress,
    isGroup,
    chatId,
    chatGuid,
    chatIdentifier,
    groupId,
    historyKey,
    sender,
    senderNormalized,
    service: normalizeIMessageInboundService(params.message.service),
    route,
    bindingResolution,
    bodyText,
    ...(addressing.body !== bodyText ? { agentBodyText: addressing.body } : {}),
    createdAt,
    replyContext: filteredReplyContext,
    effectiveWasMentioned,
    groupRequireMention: requireMention,
    commandAuthorized,
    hasControlCommand: hasControlCommandInMessage,
    groupSystemPrompt,
  };
}

/**
 * The owner's own message in someone else's chat or a group, routed by a binding with
 * match.from "owner". The channel supplies the facts (sent by the owner, the chat it was
 * sent in); core routing picks the binding. Every other message returns undefined and takes
 * the path above unchanged: with no owner binding, or none matching, or a message that does
 * not address the bound agent, the owner's message is dropped as before.
 */
async function resolveIMessageOwnerMessageInOtherChat(
  params: Parameters<typeof resolveIMessageInboundDecision>[0],
): Promise<IMessageInboundDecision | undefined> {
  const { message } = params;
  if (message.is_from_me !== true) {
    return undefined;
  }
  const bodyText = params.bodyText.trim();
  if (!bodyText || resolveIMessageReactionContext(message, bodyText)) {
    return undefined;
  }
  // A marked reply is never a command, even where an unanchored trigger still matches inside it.
  if (bodyText.startsWith(OWNER_COMMAND_REPLY_MARK)) {
    return undefined;
  }
  const isGroup = Boolean(message.is_group);
  const senderNormalized = normalizeIMessageHandle(message.sender?.trim() ?? "");
  if (!isGroup) {
    const { isSelfChat, isAmbiguousSelfThread } = classifyIMessageSelfChat(
      message,
      false,
      senderNormalized,
    );
    if (isSelfChat || isAmbiguousSelfThread) {
      return undefined;
    }
  }
  // The chat's own handle in a one-to-one chat: imsg names it as chat_identifier, Cuate as both.
  const chatHandle = normalizeIMessageHandle(
    message.chat_identifier?.trim() || message.sender?.trim() || "",
  );
  const ownerHandle = normalizeIMessageHandle(message.destination_caller_id ?? "");
  if (!isGroup && chatHandle && chatHandle === ownerHandle) {
    return undefined;
  }
  const chatId = message.chat_id ?? undefined;
  const peerId = isGroup ? (chatId != null ? String(chatId) : "") : chatHandle;
  if (!peerId) {
    return undefined;
  }
  const route = resolveOwnerAgentRoute({
    cfg: params.cfg,
    channel: "imessage",
    accountId: params.accountId,
    peer: { kind: isGroup ? "group" : "direct", id: peerId },
  });
  if (!route) {
    return undefined;
  }
  const addressing = resolveInboundAddressing({
    policy: route.addressing,
    body: bodyText,
    wasMentioned: false,
    mentionRegexes: buildMentionRegexes(params.cfg, route.agentId),
  });
  if (!addressing.addressed) {
    return undefined;
  }
  // The proof that the owner sent it is an Apple-authenticated service, never the flag alone.
  const services =
    params.inboundServices ??
    params.selfChat?.inboundServices ??
    DEFAULT_IMESSAGE_SELF_CHAT_SERVICES;
  if (!isIMessageInboundServiceAllowed(services, message.service)) {
    return { kind: "drop", reason: "service not allowed" };
  }
  if (!ownerHandle) {
    return { kind: "drop", reason: "owner message without owner handle" };
  }
  if (chatId == null) {
    return { kind: "drop", reason: "owner message without chat_id" };
  }
  const chatGuid = message.chat_guid ?? undefined;
  const chatIdentifier = message.chat_identifier ?? undefined;
  // The agent's reply goes back to this chat from the owner's own account, so it arrives here
  // as the owner's message too. Its echo is keyed by the chat the reply was sent to.
  const messageIds = uniqueStrings(
    [message.id != null ? String(message.id) : undefined, normalizeReplyField(message.guid)].filter(
      (value): value is string => Boolean(value),
    ),
  );
  const echoScope = [`${params.accountId}:${formatIMessageChatTarget(chatId)}`];
  if (chatGuid) {
    echoScope.push(`${params.accountId}:chat_guid:${chatGuid}`);
  }
  if (chatIdentifier) {
    echoScope.push(`${params.accountId}:chat_identifier:${chatIdentifier}`);
  }
  if (!isGroup) {
    echoScope.push(`${params.accountId}:imessage:${chatHandle}`);
  }
  const mediaFacts = params.mediaFacts ?? [];
  if (
    params.echoCache &&
    (await hasIMessageEchoMatch({
      echoCache: params.echoCache,
      scope: echoScope,
      text: bodyText,
      media: mediaFacts[0],
      messageIds,
      skipIdShortCircuit: !normalizeReplyField(message.guid),
      includePendingText: true,
    }))
  ) {
    return { kind: "drop", reason: "echo" };
  }
  if (detectReflectedContent(params.messageText.trim()).isReflection) {
    return { kind: "drop", reason: "reflected assistant content" };
  }
  // The owner's handle passes the same dmPolicy and allowFrom the self-chat does, as a direct
  // conversation with the owner, so no group policy or pairing applies to it.
  const ingressResolver = getIMessageRuntime().channel.inbound.ingress.createResolver({
    channelId: "imessage",
    accountId: params.accountId,
    identity: imessageIngressIdentity,
    cfg: params.cfg,
    readStoreAllowFrom: params.readStoreAllowFrom,
  });
  const hasControlCommandInMessage = hasControlCommand(bodyText, params.cfg);
  const resolveChannelIngress = (contextBinding?: ChannelIngressContextBinding) =>
    ingressResolver.message({
      subject: { stableId: ownerHandle, aliases: {} },
      conversation: { kind: "direct", id: ownerHandle },
      contextBinding,
      dmPolicy: normalizeChannelDmPolicy(params.dmPolicy) ?? "pairing",
      groupPolicy: "disabled",
      policy: { groupAllowFromFallbackToAllowFrom: false },
      allowFrom: params.allowFrom,
      groupAllowFrom: [],
      command: {
        allowTextCommands: false,
        hasControlCommand: hasControlCommandInMessage,
        directGroupAllowFrom: "effective",
      },
    });
  const access = await resolveChannelIngress();
  if (access.senderAccess.decision !== "allow") {
    return { kind: "drop", reason: "owner not allowed" };
  }
  const createdAt = message.created_at ? Date.parse(message.created_at) : undefined;
  return {
    kind: "dispatch",
    ownerCommand: true,
    ownerHandle,
    resolveChannelIngress,
    isGroup,
    chatId,
    chatGuid,
    chatIdentifier,
    groupId: isGroup ? String(chatId) : undefined,
    historyKey: undefined,
    // The chat's handle, so typing and the reply reach this chat, never the owner's self-chat.
    sender: isGroup ? ownerHandle : chatHandle,
    senderNormalized: isGroup ? ownerHandle : chatHandle,
    service: normalizeIMessageInboundService(message.service),
    route,
    bindingResolution: null,
    bodyText,
    ...(addressing.body !== bodyText ? { agentBodyText: addressing.body } : {}),
    createdAt,
    replyContext: null,
    effectiveWasMentioned: true,
    groupRequireMention: false,
    commandAuthorized: access.commandAccess.authorized,
    hasControlCommand: hasControlCommandInMessage,
    groupSystemPrompt: undefined,
  };
}

const OWNER_COMMAND_REPLY_MARK = "» ";

/**
 * A reply to an owner command that would itself match a trigger is marked with "» ", so it can
 * never re-trigger in that chat: an owner message starting with the mark is never a command.
 * Not "> ": the iMessage Markdown formatter strips blockquotes.
 */
export function guardIMessageOwnerCommandReply(
  text: string,
  policy: ReturnType<typeof resolveAgentRoute>["addressing"],
): string {
  if (!text || policy?.mode !== "triggers") {
    return text;
  }
  const { addressed } = resolveInboundAddressing({
    policy,
    body: text,
    wasMentioned: false,
    mentionRegexes: [],
  });
  return addressed ? `${OWNER_COMMAND_REPLY_MARK}${text}` : text;
}

export async function buildIMessageInboundContext(params: {
  cfg: OpenClawConfig;
  accountService: IMessageService | undefined;
  decision: IMessageInboundDispatchDecision;
  message: IMessagePayload;
  previousTimestamp?: number;
  remoteHost?: string;
  media?: {
    facts?: readonly ChannelInboundMediaInput[];
  };
  historyLimit: number;
  groupHistories: Map<string, HistoryEntry[]>;
  dmHistory?: IMessageDmHistoryContext;
  buildContext: (
    params: BuildChannelInboundEventContextParams,
  ) => BuiltChannelInboundEventContext | Promise<BuiltChannelInboundEventContext>;
}) {
  const envelopeOptions = resolveEnvelopeFormatOptions(params.cfg);
  const { decision } = params;
  const chatId = decision.chatId;
  const chatTarget =
    decision.isGroup && chatId != null ? formatIMessageChatTarget(chatId) : undefined;
  const messageGuid = normalizeReplyField(params.message.guid);
  const rememberedMessage = messageGuid
    ? await rememberIMessageReplyCache({
        accountId: decision.route.accountId,
        messageId: messageGuid,
        chatGuid: decision.chatGuid,
        chatIdentifier: decision.chatIdentifier,
        chatId: decision.chatId,
        timestamp: Date.now(),
        isFromMe: false,
      })
    : null;
  // Only surface the gateway-allocated shortId — never the raw chat.db
  // ROWID. Mixing the two namespaces means the agent can call back with a
  // numeric id that the gateway will treat as a shortId but never issued
  // (e.g. chat.db rowid 13 with shortIds only allocated 1..10), and the
  // resolver throws "no longer available". When we have no guid we have
  // no stable handle to expose, so drop the field rather than leak rowids.
  const messageSid = rememberedMessage?.shortId || undefined;

  const replySuffix = decision.replyContext
    ? `\n\n[Replying to ${decision.replyContext.sender ?? "unknown sender"}${
        decision.replyContext.id ? ` id:${decision.replyContext.id}` : ""
      }]\n${decision.replyContext.body}\n[/Replying]`
    : "";

  // An owner command in another chat carries nothing the other participants set or wrote: no
  // group name or member list, no history and no quoted message, as the watcher it replaces.
  const ownerHandle = decision.ownerCommand ? decision.ownerHandle : undefined;
  // Who will read the reply, written by the gateway: the owner's contact name where the transport
  // knows one, flattened to one short line since it enters trusted context, else the handle.
  const contactNames = new Map(
    Object.entries(params.message.participant_names ?? {}).map(([handle, name]) => [
      normalizeIMessageHandle(handle),
      truncateUtf16Safe(
        Array.from(name, (ch) => {
          const code = ch.codePointAt(0) ?? 0;
          return code < 0x20 || code === 0x7f || ch === "[" || ch === "]" ? " " : ch;
        })
          .join("")
          .replace(/\s+/g, " ")
          .trim(),
        60,
      ),
    ]),
  );
  const ownerAudienceNotice =
    ownerHandle && decision.route.owner
      ? buildOwnerAudienceNotice({
          agentId: decision.route.agentId,
          chatKind: decision.isGroup ? "group" : "direct",
          participants: (decision.isGroup
            ? (params.message.participants ?? [])
            : [decision.senderNormalized]
          )
            .map((id) => normalizeIMessageHandle(id))
            .filter((id) => id && id !== ownerHandle)
            .map((id) => (contactNames.get(id) ? { id, name: contactNames.get(id) } : { id })),
          policy: decision.route.owner,
        })
      : undefined;
  const chatName = ownerHandle ? undefined : (params.message.chat_name ?? undefined);
  const senderDisplayName = normalizeNonEmpty(params.message.sender_name ?? "");
  const directConversationName =
    senderDisplayName ?? normalizeNonEmpty(chatName ?? "") ?? decision.senderNormalized;
  const conversationName = decision.isGroup
    ? (normalizeNonEmpty(chatName ?? "") ?? undefined)
    : directConversationName;

  const fromLabel = formatInboundFromLabel({
    isGroup: decision.isGroup,
    groupLabel: chatName,
    groupId: chatId !== undefined ? String(chatId) : "unknown",
    groupFallback: "Group",
    directLabel: directConversationName,
    directId: decision.sender,
  });

  const body = formatInboundEnvelope({
    channel: "iMessage",
    from: fromLabel,
    timestamp: decision.createdAt,
    body: `${decision.agentBodyText ?? decision.bodyText}${replySuffix}`,
    chatType: decision.isGroup ? "group" : "direct",
    sender: ownerHandle
      ? { name: ownerHandle, id: ownerHandle }
      : { name: senderDisplayName ?? decision.senderNormalized, id: decision.sender },
    previousTimestamp: params.previousTimestamp,
    envelope: envelopeOptions,
    ...(ownerHandle ? { fromMe: true } : {}),
  });

  let combinedBody = body;
  if (!ownerHandle && !decision.isGroup && params.dmHistory?.body) {
    combinedBody = `${params.dmHistory.body}\n\n${combinedBody}`;
  }
  if (decision.isGroup && decision.historyKey) {
    const channelHistory = createChannelHistoryWindow({ historyMap: params.groupHistories });
    combinedBody = channelHistory.buildPendingContext({
      historyKey: decision.historyKey,
      limit: params.historyLimit,
      currentMessage: combinedBody,
      formatEntry: (entry) =>
        formatInboundEnvelope({
          channel: "iMessage",
          from: fromLabel,
          timestamp: entry.timestamp,
          body: `${entry.body}${entry.messageId ? ` [id:${entry.messageId}]` : ""}`,
          chatType: "group",
          senderLabel: entry.sender,
          envelope: envelopeOptions,
        }),
    });
  }

  const directService =
    resolveIMessageDirectChatService(params.accountService, decision.chatGuid) ?? "auto";
  const imessageTo = decision.isGroup
    ? chatTarget || `imessage:${decision.sender}`
    : `${directService}:${decision.sender}`;
  // Async follow-ups need a service-qualified durable origin. Immediate direct replies use the
  // provider's exact chat ID instead, so service auto-detection cannot erase the current binding.
  const imessageFrom = decision.isGroup ? `imessage:group:${chatId ?? "unknown"}` : imessageTo;
  const replyTarget = decision.isGroup
    ? imessageTo
    : chatId != null
      ? `chat_id:${chatId}`
      : decision.chatGuid
        ? `chat_guid:${decision.chatGuid}`
        : imessageTo;
  const inboundHistory =
    !ownerHandle && !decision.isGroup && params.dmHistory?.inboundHistory
      ? params.dmHistory.inboundHistory
      : decision.isGroup && decision.historyKey && params.historyLimit > 0
        ? createChannelHistoryWindow({ historyMap: params.groupHistories }).buildInboundHistory({
            historyKey: decision.historyKey,
            limit: params.historyLimit,
          })
        : undefined;

  const media = await toInboundMediaFactsWithMetadata(
    params.media?.facts?.map((entry) => ({ ...entry, url: entry.url ?? entry.path })),
  );
  const channelIngress = await decision.resolveChannelIngress({
    agentId: decision.route.agentId,
    sessionKey: decision.route.sessionKey,
    messageId: messageSid,
    inboundEventKind: "user_request",
  });
  const ctxPayload = await params.buildContext({
    channelIngress,
    channel: "imessage",
    supplemental: {
      quote: decision.replyContext
        ? {
            id: decision.replyContext.id,
            body: decision.replyContext.body,
            sender: decision.replyContext.sender,
          }
        : undefined,
      groupSystemPrompt: ownerHandle
        ? ownerAudienceNotice
        : decision.isGroup
          ? decision.groupSystemPrompt
          : undefined,
    },
    media,
    messageId: messageSid,
    messageIdFull: messageGuid,
    timestamp: decision.createdAt,
    from: imessageFrom,
    sender: ownerHandle
      ? { id: ownerHandle, name: ownerHandle, isSelf: true }
      : {
          id: decision.sender,
          name: senderDisplayName ?? decision.senderNormalized,
          isSelf: params.message.is_from_me === true,
        },
    conversation: {
      kind: decision.isGroup ? "group" : "direct",
      id: chatId != null ? String(chatId) : decision.sender,
      // The owner's session keeps its own conversation; this chat never becomes its route.
      ...((decision.isGroup && chatId == null) || ownerHandle
        ? {}
        : {
            routePeer: {
              kind: decision.isGroup ? ("group" as const) : ("direct" as const),
              id: decision.isGroup ? String(chatId) : decision.senderNormalized,
            },
          }),
      label: conversationName,
    },
    route: {
      ...decision.route,
      routeSessionKey: decision.route.sessionKey,
    },
    reply: {
      to: replyTarget,
    },
    message: {
      body: combinedBody,
      bodyForAgent: decision.agentBodyText ?? decision.bodyText,
      inboundHistory,
      rawBody: decision.bodyText,
      commandBody: decision.bodyText,
    },
    sessionTranscript: { historyLimit: decision.isGroup && !ownerHandle ? params.historyLimit : 0 },
    access: {
      mentions: {
        canDetectMention: decision.isGroup,
        wasMentioned: decision.effectiveWasMentioned,
      },
      commands: {
        authorized: decision.commandAuthorized,
      },
    },
    extra: {
      GroupSubject: decision.isGroup ? chatName : undefined,
      GroupRequireMention: decision.isGroup ? decision.groupRequireMention : undefined,
      GroupMembers:
        decision.isGroup && !ownerHandle
          ? (params.message.participants ?? []).filter(Boolean).join(", ")
          : undefined,
      MediaRemoteHost: params.remoteHost,
      CommandSource:
        decision.commandAuthorized && decision.hasControlCommand ? ("text" as const) : undefined,
    },
  });

  return { ctxPayload, fromLabel, chatTarget, imessageTo, inboundHistory };
}
