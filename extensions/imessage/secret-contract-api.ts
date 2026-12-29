import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import {
  collectSecretInputAssignment,
  createChannelSecretContract,
  hasOwnProperty,
  isRecord,
} from "openclaw/plugin-sdk/channel-secret-basic-runtime";

const CUATE_SECRET_FIELDS = [["tokenRef"], ["hook", "secretRef"], ["hook", "keyRef"]] as const;
const CUATE_SECRET_PATHS = CUATE_SECRET_FIELDS.map((field) => `cuate.${field.join(".")}`);

type CollectParams = Parameters<Parameters<typeof createChannelSecretContract>[0]["collect"]>[0];

function collectCuateBlock(
  params: CollectParams,
  cuate: Record<string, unknown>,
  pathPrefix: string,
  owners: ReadonlyArray<{ accountId: string; account: Record<string, unknown> }>,
  inactiveReason: string,
): void {
  const { accounts: _accounts, ...channelDefaults } = params.channel;
  for (const field of CUATE_SECRET_FIELDS) {
    const holder = field.length === 1 ? cuate : cuate[field[0]];
    if (!isRecord(holder)) {
      continue;
    }
    const key = field[field.length - 1] as string;
    const path = `${pathPrefix}.${field.join(".")}`;
    const apply = (value: unknown) => {
      holder[key] = value;
    };
    if (owners.length === 0) {
      collectSecretInputAssignment({
        value: holder[key],
        path,
        expected: "string",
        defaults: params.defaults,
        context: params.context,
        active: false,
        inactiveReason,
        apply,
      });
      continue;
    }
    for (const { accountId, account } of owners) {
      collectSecretInputAssignment({
        value: holder[key],
        path,
        expected: "string",
        defaults: params.defaults,
        context: params.context,
        owner: {
          ownerKind: "account",
          ownerId: `imessage:${normalizeAccountId(accountId)}`,
          requiredForGateway: false,
          disposition: "isolate",
          contract: { channel: channelDefaults, account },
        },
        apply,
      });
    }
  }
}

export const channelSecrets = createChannelSecretContract({
  channelKey: "imessage",
  account: CUATE_SECRET_PATHS,
  channel: CUATE_SECRET_PATHS,
  collect(params) {
    const { channel, surface } = params;
    const usesCuate = (account: Record<string, unknown>) =>
      (account.transport ?? channel.transport) === "cuate";
    if (isRecord(channel.cuate)) {
      const owners = surface.hasExplicitAccounts
        ? surface.accounts.filter(
            ({ account, enabled }) =>
              enabled && !hasOwnProperty(account, "cuate") && usesCuate(account),
          )
        : surface.channelEnabled && usesCuate(channel)
          ? [{ accountId: "default", account: {} }]
          : [];
      collectCuateBlock(
        params,
        channel.cuate,
        "channels.imessage.cuate",
        owners,
        "no enabled iMessage account uses this top-level Cuate server.",
      );
    }
    if (!surface.hasExplicitAccounts) {
      return;
    }
    for (const entry of surface.accounts) {
      if (!isRecord(entry.account.cuate)) {
        continue;
      }
      collectCuateBlock(
        params,
        entry.account.cuate,
        `channels.imessage.accounts.${entry.accountId}.cuate`,
        entry.enabled && usesCuate(entry.account) ? [entry] : [],
        "iMessage account is disabled or does not use the cuate transport.",
      );
    }
  },
});

export const { secretTargetRegistryEntries, collectRuntimeConfigAssignments } = channelSecrets;
