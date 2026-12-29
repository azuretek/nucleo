import { resolveSecretInputString } from "openclaw/plugin-sdk/secret-input";
import type { IMessageAccountConfig } from "../account-types.js";
import { parseCuateHookKeys, parseCuateHookSecrets, type CuateHookKeys } from "./hook.js";

export type IMessageTransportKind = "cuate" | "imsg";

export type ResolvedCuateAccount = {
  url: string;
  token: string;
  secrets: string[];
  keys: CuateHookKeys;
  catchUp: boolean;
};

export function resolveIMessageTransport(
  config: Pick<IMessageAccountConfig, "transport">,
): IMessageTransportKind {
  return config.transport === "cuate" ? "cuate" : "imsg";
}

export function resolveCuateAccount(params: {
  accountId: string;
  config: IMessageAccountConfig;
}): ResolvedCuateAccount {
  const cuate = params.config.cuate;
  if (!cuate) {
    throw new Error(
      `iMessage account ${params.accountId} uses transport cuate but has no cuate block.`,
    );
  }
  const path = `channels.imessage.cuate`;
  const read = (value: unknown, field: string) => {
    const resolved = resolveSecretInputString({ value, path: `${path}.${field}`, mode: "strict" });
    if (resolved.status !== "available" || !resolved.value) {
      throw new Error(
        `iMessage Cuate ${field} for account ${params.accountId} did not resolve to a value.`,
      );
    }
    return resolved.value;
  };
  const secrets = parseCuateHookSecrets(read(cuate.hook.secretRef, "hook.secretRef"));
  if (secrets.length === 0) {
    throw new Error(
      `iMessage Cuate hook.secretRef for account ${params.accountId} resolved to no secret.`,
    );
  }
  return {
    url: cuate.url,
    token: read(cuate.tokenRef, "tokenRef"),
    secrets,
    keys: parseCuateHookKeys(read(cuate.hook.keyRef, "hook.keyRef")),
    catchUp: cuate.catchUp !== false,
  };
}

export function resolveCuateClientParams(params: {
  accountId: string;
  config: IMessageAccountConfig;
}): { url: string; token: string } {
  const { url, token } = resolveCuateAccount(params);
  return { url, token };
}
