/**
 * iMessage channel config types shared by core schema, bundled plugin runtime, and plugin SDK exports.
 * Root fields apply to the default account; `accounts` entries override them per account.
 */
import type { AgentRouteBindingAddressing } from "./types.agents.js";
import type {
  ChannelReactionConfig,
  ChannelReadReceiptConfig,
  CommonChannelGroupConfig,
  CommonChannelMessagingConfig,
  MultiAccountChannelConfig,
} from "./types.channel-messaging-common.js";
import type { SecretInput } from "./types.secrets.js";

/** Private-API and helper actions the iMessage runtime may expose to agents. */
export type IMessageActionConfig = {
  reactions?: boolean;
  edit?: boolean;
  unsend?: boolean;
  reply?: boolean;
  sendWithEffect?: boolean;
  renameGroup?: boolean;
  setGroupIcon?: boolean;
  addParticipant?: boolean;
  removeParticipant?: boolean;
  leaveGroup?: boolean;
  sendAttachment?: boolean;
  polls?: boolean;
};

/** Inbound tapback notification policy. */
export type IMessageReactionNotificationMode = "off" | "own" | "all";
export type IMessageSendTransport = "auto" | "bridge" | "applescript";
export type IMessageInboundService = "iMessage" | "SMS" | "RCS";
export type IMessageTransport = "cuate" | "imsg";

export type IMessageCuateConfig = {
  url: string;
  tokenRef: SecretInput;
  hook: {
    secretRef: SecretInput;
    keyRef: SecretInput;
  };
  catchUp?: boolean;
};

export type IMessageAccountConfig = Omit<
  CommonChannelMessagingConfig,
  "mentionPatterns" | "replyToMode"
> &
  ChannelReadReceiptConfig &
  ChannelReactionConfig<IMessageReactionNotificationMode> & {
    /** imsg CLI binary path (default: imsg). */
    cliPath?: string;
    /** Optional Messages db path override. */
    dbPath?: string;
    /** Remote SSH host token for SCP attachment fetches (`host` or `user@host`). */
    remoteHost?: string;
    /** Enable or disable private API message actions. */
    actions?: IMessageActionConfig;
    /** Optional default send service (imessage|sms|auto). */
    service?: "imessage" | "sms" | "auto";
    inboundServices?: IMessageInboundService[];
    manageBridge?: boolean;
    observeOnly?: boolean;
    requireBinding?: boolean;
    selfChat?: {
      agentId: string;
      inboundServices?: IMessageInboundService[];
      /** Which self-chat notes reach the agent; the same policy a route binding's addressing takes. Default: always. */
      addressing?: AgentRouteBindingAddressing;
    };
    /** Preferred imsg RPC send transport. Default: auto. */
    sendTransport?: IMessageSendTransport;
    /** How this account reaches Messages. Default: imsg, unchanged from upstream. */
    transport?: IMessageTransport;
    /** Cuate server this account reads and sends through when transport is cuate. */
    cuate?: IMessageCuateConfig;
    /** Optional default region (used when sending SMS). */
    region?: string;
    /** Include attachments + reactions in watch payloads. */
    includeAttachments?: boolean;
    /** Allowed local iMessage attachment roots (supports single-segment `*` wildcards). */
    attachmentRoots?: string[];
    /** Allowed remote iMessage attachment roots for SCP fetches (supports `*`). */
    remoteAttachmentRoots?: string[];
    /** Timeout for probe/RPC operations in milliseconds (default: 10000). */
    probeTimeoutMs?: number;
    groups?: Record<
      string,
      Omit<CommonChannelGroupConfig, "skills" | "enabled" | "allowFrom"> & {
        /** Override mention gating in native reply threads whose root this account sent. */
        requireMentionInBotThreads?: boolean;
      }
    >;
    /**
     * Catchup: replay inbound messages that arrived in `chat.db` while the
     * gateway was offline (crash, restart, mac sleep). Disabled by default.
     */
    catchup?: {
      /** Master switch. Default `false`. */
      enabled?: boolean;
      /**
       * Maximum age of replayable messages in minutes. Messages older than
       * `now - maxAgeMinutes` are skipped even when the cursor is older.
       * Defense against runaway replay. Default
       * `120` (2 h). Clamp `[1, 720]`.
       */
      maxAgeMinutes?: number;
      /**
       * Maximum messages to replay per catchup pass. Default `50`. Clamp
       * `[1, 500]`.
       */
      perRunLimit?: number;
      /**
       * On first run when no cursor exists, look back this many minutes.
       * Default `30`.
       */
      firstRunLookbackMinutes?: number;
      /**
       * Per-message retry ceiling. After this many consecutive failed
       * dispatch attempts against the same message guid, catchup logs a
       * `warn` and force-advances the cursor past the wedged message.
       * Default `10`. Clamp `[1, 1000]`.
       */
      maxFailureRetries?: number;
    };
  };

/** Top-level iMessage config, with optional account map layered over default account fields. */
export type IMessageConfig = MultiAccountChannelConfig<IMessageAccountConfig>;
