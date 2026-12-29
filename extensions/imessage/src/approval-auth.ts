import { createChannelApprovalAuth } from "openclaw/plugin-sdk/approval-auth-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveIMessageAccount } from "./accounts.js";
import {
  DEFAULT_IMESSAGE_SELF_CHAT_SERVICES,
  isIMessageInboundServiceAllowed,
} from "./monitor/message-service.js";
import { normalizeIMessageHandle } from "./targets.js";

function normalizeIMessageApproverId(value: string | number): string | undefined {
  // Normalize first so service-prefixed direct handles (`imessage:+...`,
  // `sms:+...`, `auto:+...`) are stripped to their bare identifier before we
  // decide whether to reject the entry. After normalization only the
  // conversation-target prefixes (chat_id / chat_guid / chat_identifier) remain
  // as illegal approver shapes — service-prefixed direct handles are valid
  // approver values that map to a specific phone/email.
  const normalized = normalizeIMessageHandle(String(value));
  if (
    !normalized ||
    normalized.startsWith("chat_id:") ||
    normalized.startsWith("chat_guid:") ||
    normalized.startsWith("chat_identifier:")
  ) {
    return undefined;
  }
  return normalized;
}

function normalizeIMessageApproverEntry(value: string | number): string | undefined {
  return String(value).trim() === "*" ? "*" : normalizeIMessageApproverId(value);
}

const imessageApproval = createChannelApprovalAuth({
  channelLabel: "iMessage",
  resolveInputs: ({ cfg, accountId }) => {
    const account = resolveIMessageAccount({ cfg, accountId });
    return { allowFrom: account.config.allowFrom };
  },
  normalizeApprover: normalizeIMessageApproverEntry,
  normalizeSenderId: normalizeIMessageApproverId,
  isWildcardAuthorized: ({ purpose, approvers }) => purpose === "action" && approvers.includes("*"),
});

export const getIMessageApprovalApprovers = imessageApproval.resolveApprovers;

export function isIMessageApprovalServiceAllowed(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  service: string | null | undefined;
}): boolean {
  const account = resolveIMessageAccount({ cfg: params.cfg, accountId: params.accountId });
  const { inboundServices, selfChat } = account.config;
  const allowed =
    inboundServices ??
    (selfChat ? (selfChat.inboundServices ?? DEFAULT_IMESSAGE_SELF_CHAT_SERVICES) : undefined);
  return isIMessageInboundServiceAllowed(allowed, params.service);
}
export const imessageApprovalAuth = imessageApproval.approvalAuth;
