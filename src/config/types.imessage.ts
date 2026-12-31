import type { AgentRouteBindingAddressing } from "./types.agents.js";
import type {
  ChannelReactionConfig,
  ChannelReadReceiptConfig,
  CommonChannelGroupConfig,
  CommonChannelMessagingConfig,
  MultiAccountChannelConfig,
} from "./types.channel-messaging-common.js";
import type { SecretInput } from "./types.secrets.js";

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
    cliPath?: string;
    dbPath?: string;
    remoteHost?: string;
    actions?: IMessageActionConfig;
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
    sendTransport?: IMessageSendTransport;
    /** How this account reaches Messages. Default: imsg, unchanged from upstream. */
    transport?: IMessageTransport;
    /** Cuate server this account reads and sends through when transport is cuate. */
    cuate?: IMessageCuateConfig;
    region?: string;
    includeAttachments?: boolean;
    attachmentRoots?: string[];
    remoteAttachmentRoots?: string[];
    probeTimeoutMs?: number;
    groups?: Record<
      string,
      Omit<CommonChannelGroupConfig, "skills" | "enabled" | "allowFrom"> & {
        requireMentionInBotThreads?: boolean;
      }
    >;
    catchup?: {
      enabled?: boolean;
      maxAgeMinutes?: number;
      perRunLimit?: number;
      firstRunLookbackMinutes?: number;
      maxFailureRetries?: number;
    };
  };

export type IMessageConfig = MultiAccountChannelConfig<IMessageAccountConfig>;
