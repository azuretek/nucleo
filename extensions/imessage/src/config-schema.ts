import {
  buildChannelConfigSchema,
  buildChannelReactionShape,
  buildChannelAccountSchemaParts,
  buildGroupEntrySchema,
  ChannelDeliveryStreamingConfigSchema,
  ChannelSendReadReceiptsSchema,
  ExecutableTokenSchema,
  isSafeScpRemoteHost,
  isValidInboundPathRootPattern,
  refineChannelDmPolicy,
} from "openclaw/plugin-sdk/channel-config-schema";
import { createChannelConfigUiHints } from "openclaw/plugin-sdk/channel-core";
import type { ChannelConfigUiHint } from "openclaw/plugin-sdk/core";
import {
  buildSecretInputSchema,
  registerSensitiveConfigSchema,
} from "openclaw/plugin-sdk/secret-input";
import { z } from "zod";
import { IMESSAGE_INBOUND_SERVICES } from "./monitor/message-service.js";

// Same shape as a route binding's addressing, so the owner's self-chat follows the same rule.
const IMessageSelfChatAddressingSchema = z
  .object({
    mode: z.enum(["always", "triggers", "mention"]),
    triggers: z.array(z.string().min(1)).min(1).optional(),
    stripTrigger: z.boolean().optional(),
  })
  .strict();

const iMessageChannelConfigUiHints = {
  "": {
    label: "iMessage",
    help: "iMessage channel provider configuration for CLI integration and DM access policy handling. Use explicit CLI paths when runtime environments have non-standard binary locations.",
  },
  ...createChannelConfigUiHints({
    channelLabel: "iMessage",
    dmPolicy: { channelKey: "imessage" },
    configWrites: true,
  }),
  allowFrom: { presentation: "phone-number" },
  defaultTo: { presentation: "phone-number" },
  groupAllowFrom: { presentation: "phone-number" },
  "groups.*.requireMentionInBotThreads": {
    label: "iMessage Bot Thread Mention Requirement",
    help: "Override mention gating in native reply threads started by this account. False allows unmentioned replies; true requires a mention and keeps threads quiet when mention patterns are disabled. Omit to preserve normal gating. Ownership uses the bounded cache of messages OpenClaw sent; sender restrictions still apply.",
  },
  "accounts.*.groups.*.requireMentionInBotThreads": {
    label: "iMessage Account Bot Thread Mention Requirement",
    help: "Override mention gating in native reply threads whose root this account sent. Unknown or evicted roots keep the group's normal mention requirement.",
  },
  "accounts.*.allowFrom.*": { presentation: "phone-number" },
  "accounts.*.defaultTo": { presentation: "phone-number" },
  "accounts.*.groupAllowFrom.*": { presentation: "phone-number" },
  cliPath: {
    label: "iMessage CLI Path",
    help: "Filesystem path to the iMessage bridge CLI binary used for send/receive operations. Set explicitly when the binary is not on PATH in service runtime environments.",
  },
  inboundServices: {
    label: "iMessage Inbound Services",
    help: 'Services an inbound message must have arrived on to be accepted, for example ["iMessage"]. SMS and RCS sender numbers are not authenticated. A message that reports no service is refused while this is set, and tapback or poll approvals follow the same list. Unset accepts every service.',
  },
  manageBridge: {
    label: "iMessage Manage Bridge",
    help: "Set false when another program on the Mac supervises Messages and the imsg private API helper. OpenClaw then never runs `imsg launch` on a bridge stall and reports the stall instead. Default: true.",
  },
  observeOnly: {
    label: "iMessage Observe Only",
    help: "Receive and decide every message exactly as live, and log one line per message with the routing decision, but hand nothing to any agent and send nothing: no replies, typing, read receipts, reactions, edits, approvals or bridge launch. Use it to shadow-run beside another bridge. Default: false.",
  },
  requireBinding: {
    label: "iMessage Require Binding",
    help: "Drop and log a sender whose conversation matches no binding instead of routing it to a default agent. Use with one agent per person.",
  },
  selfChat: {
    label: "iMessage Owner Self-Chat",
    help: "Route messages you send to yourself, in your own self-chat thread, to one agent. That agent is reserved for this route; other conversations that would reach it are dropped. Received copies of self-chat rows are always dropped.",
  },
  "selfChat.agentId": {
    label: "iMessage Owner Self-Chat Agent",
    help: "Agent that answers your self-chat thread, for example main.",
  },
  "selfChat.inboundServices": {
    label: "iMessage Owner Self-Chat Services",
    help: 'Services a self-chat row must use to reach the owner agent. Default: ["iMessage"].',
  },
  "selfChat.addressing": {
    label: "iMessage Owner Self-Chat Addressing",
    help: 'Which self-chat notes reach the owner agent, with the same policy a binding\'s addressing takes: "always" (the default), "triggers" (only notes matching a trigger, with the leading trigger stripped unless stripTrigger is false) or "mention". Unaddressed notes are dropped as not addressed.',
  },
  transport: {
    label: "iMessage Transport",
    help: 'How this account reaches Messages. "imsg" (the default) runs imsg from the Gateway with every feature it has always had. "cuate" opts in to reading and sending through a Cuate server on the Mac instead.',
  },
  cuate: {
    label: "iMessage Cuate Server",
    help: "The Cuate server this account uses when transport is cuate. Secrets are SecretRefs, never inline values.",
  },
  "cuate.url": {
    label: "Cuate Server URL",
    help: "https base URL of the Cuate server on your tailnet, for example https://mac.example.ts.net.",
  },
  "cuate.tokenRef": {
    label: "Cuate Token",
    help: "SecretRef to a Cuate token with the agent scope.",
  },
  "cuate.hook.secretRef": {
    label: "Cuate Hook Secret",
    help: "SecretRef to the hook's signing secret. While Cuate rotates, it may hold both secrets, one per line.",
  },
  "cuate.hook.keyRef": {
    label: "Cuate Hook Key",
    help: 'SecretRef to the hook encryption key as Cuate prints it, "<kid> <key>", one line per key while rotating.',
  },
  "cuate.catchUp": {
    label: "Cuate Catch-Up",
    help: "Read back what changed while the Gateway was down or a delivery was lost, from a stored cursor. Default: true.",
  },
  sendTransport: {
    label: "iMessage Send Transport",
    help: 'Preferred imsg RPC send transport for normal outbound replies. "auto" uses the IMCore bridge when available, "bridge" requires it, and "applescript" forces Messages automation.',
  },
} satisfies Record<string, ChannelConfigUiHint>;

const IMessageActionSchema = z
  .object({
    reactions: z.boolean().optional(),
    edit: z.boolean().optional(),
    unsend: z.boolean().optional(),
    reply: z.boolean().optional(),
    sendWithEffect: z.boolean().optional(),
    renameGroup: z.boolean().optional(),
    setGroupIcon: z.boolean().optional(),
    addParticipant: z.boolean().optional(),
    removeParticipant: z.boolean().optional(),
    leaveGroup: z.boolean().optional(),
    sendAttachment: z.boolean().optional(),
    polls: z.boolean().optional(),
  })
  .strict()
  .optional();

const CuateSecretRefSchema = registerSensitiveConfigSchema(
  buildSecretInputSchema().refine((value) => typeof value !== "string", {
    message: "expected a SecretRef; Cuate credentials are never written inline",
  }),
);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function isCuateServerUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" ||
        (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

const IMessageCuateSchema = z
  .object({
    url: z.string().refine(isCuateServerUrl, "expected an https base URL (http only for loopback)"),
    tokenRef: CuateSecretRefSchema,
    hook: z.object({ secretRef: CuateSecretRefSchema, keyRef: CuateSecretRefSchema }).strict(),
    catchUp: z.boolean().optional(),
  })
  .strict();

const { accountShape, rootPolicyShape } = buildChannelAccountSchemaParts({
  omit: ["mentionPatterns", "replyToMode"],
  streaming: ChannelDeliveryStreamingConfigSchema.optional(),
  mediaMaxMb: z.number().int().positive().optional(),
});

const IMessageAccountSchemaBase = z
  .object({
    ...accountShape,
    cliPath: ExecutableTokenSchema.optional(),
    dbPath: z.string().optional(),
    remoteHost: z
      .string()
      .refine(isSafeScpRemoteHost, "expected SSH host or user@host (no spaces/options)")
      .optional(),
    actions: IMessageActionSchema,
    service: z.union([z.literal("imessage"), z.literal("sms"), z.literal("auto")]).optional(),
    inboundServices: z.array(z.enum(IMESSAGE_INBOUND_SERVICES)).min(1).optional(),
    manageBridge: z.boolean().optional(),
    observeOnly: z.boolean().optional(),
    requireBinding: z.boolean().optional(),
    selfChat: z
      .object({
        agentId: z.string().trim().min(1),
        inboundServices: z.array(z.enum(IMESSAGE_INBOUND_SERVICES)).min(1).optional(),
        addressing: IMessageSelfChatAddressingSchema.optional(),
      })
      .strict()
      .optional(),
    sendTransport: z.enum(["auto", "bridge", "applescript"]).optional(),
    transport: z.enum(["cuate", "imsg"]).optional(),
    cuate: IMessageCuateSchema.optional(),
    region: z.string().optional(),
    includeAttachments: z.boolean().optional(),
    attachmentRoots: z
      .array(z.string().refine(isValidInboundPathRootPattern, "expected absolute path root"))
      .optional(),
    remoteAttachmentRoots: z
      .array(z.string().refine(isValidInboundPathRootPattern, "expected absolute path root"))
      .optional(),
    probeTimeoutMs: z.number().int().positive().optional(),
    sendReadReceipts: ChannelSendReadReceiptsSchema,
    ...buildChannelReactionShape({ notificationModes: ["off", "own", "all"] }),
    catchup: z
      .object({
        enabled: z.boolean().optional(),
        maxAgeMinutes: z.number().int().min(1).max(720).optional(),
        perRunLimit: z.number().int().min(1).max(500).optional(),
        firstRunLookbackMinutes: z.number().int().min(1).max(720).optional(),
        maxFailureRetries: z.number().int().min(1).max(1000).optional(),
      })
      .strict()
      .optional(),
    groups: z
      .record(
        z.string(),
        buildGroupEntrySchema(
          { requireMentionInBotThreads: z.boolean().optional() },
          { omit: ["skills", "enabled", "allowFrom"] },
        ).optional(),
      )
      .optional(),
  })
  .strict();

export const IMessageConfigSchema = IMessageAccountSchemaBase.extend({
  ...rootPolicyShape,
  // Account-level schemas skip allowFrom validation because accounts inherit
  // allowFrom from the parent channel config at runtime.
  accounts: z.record(z.string(), IMessageAccountSchemaBase.optional()).optional(),
  defaultAccount: z.string().optional(),
}).superRefine((value, ctx) => {
  refineChannelDmPolicy({ channelId: "imessage", value, ctx });
  const rootUsesCuate = value.transport === "cuate";
  if (rootUsesCuate && !value.cuate) {
    ctx.addIssue({
      code: "custom",
      path: ["cuate"],
      message: 'transport "cuate" needs channels.imessage.cuate with url, tokenRef and hook',
    });
  }

  if (!value.accounts) {
    return;
  }
  for (const [accountId, account] of Object.entries(value.accounts)) {
    if (!account) {
      continue;
    }
    refineChannelDmPolicy({ channelId: "imessage", value, accountId, ctx });
    if ((account.transport ?? value.transport) === "cuate" && !(account.cuate ?? value.cuate)) {
      ctx.addIssue({
        code: "custom",
        path: ["accounts", accountId, "cuate"],
        message: `transport "cuate" needs a cuate block for account ${accountId} or at the channel root`,
      });
    }
  }
});

export const IMessageChannelConfigSchema = buildChannelConfigSchema(IMessageConfigSchema, {
  uiHints: iMessageChannelConfigUiHints,
});
