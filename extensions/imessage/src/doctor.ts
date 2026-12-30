import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import type { OpenClawConfig } from "openclaw/plugin-sdk/account-resolution";
import type { ChannelDoctorAdapter } from "openclaw/plugin-sdk/channel-contract";
import {
  collectIMessageDuplicateAccountSourceWarnings,
  listIMessageAccountIds,
  resolveIMessageAccount,
} from "./accounts.js";

const IMSG_ONLY_KEYS = [
  "cliPath",
  "dbPath",
  "remoteHost",
  "sendTransport",
  "manageBridge",
  "catchup",
  "probeTimeoutMs",
] as const;

export function collectIMessageTransportWarnings(cfg: OpenClawConfig): string[] {
  const warnings: string[] = [];
  for (const accountId of listIMessageAccountIds(cfg)) {
    const account = resolveIMessageAccount({ cfg, accountId });
    if (!account.enabled || account.config.transport !== "cuate") {
      continue;
    }
    const ignored = IMSG_ONLY_KEYS.filter((key) => account.config[key] !== undefined);
    if (ignored.length > 0) {
      const scope =
        accountId === DEFAULT_ACCOUNT_ID
          ? "channels.imessage"
          : `channels.imessage.accounts.${accountId}`;
      warnings.push(
        `- ${scope}: transport "cuate" ignores ${ignored.join(", ")}; the Cuate server on the Mac owns Messages and its bridge.`,
      );
    }
  }
  return warnings;
}

export function collectIMessageObserveOnlyWarnings(cfg: OpenClawConfig): string[] {
  return listIMessageAccountIds(cfg).flatMap((accountId) => {
    const account = resolveIMessageAccount({ cfg, accountId });
    if (!account.enabled || account.config.observeOnly !== true) {
      return [];
    }
    const scope =
      accountId === DEFAULT_ACCOUNT_ID
        ? "channels.imessage"
        : `channels.imessage.accounts.${accountId}`;
    return [
      `- ${scope}: observe-only; it logs a routing decision for every message but dispatches nothing to any agent and sends nothing. Remove observeOnly to go live.`,
    ];
  });
}

export const imessageDoctor: ChannelDoctorAdapter = {
  groupAllowFromFallbackToAllowFrom: false,
  collectPreviewWarnings: ({ cfg }) => [
    ...collectIMessageDuplicateAccountSourceWarnings({ cfg }),
    ...collectIMessageTransportWarnings(cfg),
    ...collectIMessageObserveOnlyWarnings(cfg),
  ],
};
