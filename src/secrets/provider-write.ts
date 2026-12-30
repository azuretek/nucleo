/** Writes one secret value through the configured provider a SecretRef reads it from. */
import path from "node:path";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  ExecSecretProviderConfig,
  ManualExecSecretProviderConfig,
} from "../config/types.secrets.js";
import { resolveUpdateRehearsalRoot } from "../infra/update-rehearsal-paths.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { getCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import {
  loadPluginManifestRegistryCore,
  type PluginManifestRegistry,
} from "../plugins/manifest-registry.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { assertSecureExecCommandPath } from "./exec-provider-path-validation.js";
import {
  isPluginIntegrationSecretProviderConfig,
  resolveSecretProviderIntegrationWriteConfig,
} from "./provider-integrations.js";
import {
  ENV_SECRET_REF_ID_RE,
  formatExecSecretRefIdValidationMessage,
  isValidExecSecretRefId,
  isValidSecretProviderAlias,
  resolveDefaultSecretProviderAlias,
} from "./ref-contract.js";
import { isRecord, normalizePositiveTimerMs } from "./shared.js";

const DEFAULT_EXEC_WRITE_TIMEOUT_MS = 30_000;
const EXEC_WRITE_MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_WRITE_VALUE_BYTES = 64 * 1024;
const MAX_WRITE_ERROR_CHARS = 512;

export type SecretProviderWriteErrorCode =
  | "SECRET_PROVIDER_WRITE_INVALID"
  | "SECRET_PROVIDER_WRITE_UNSUPPORTED"
  | "SECRET_PROVIDER_WRITE_FAILED";

export class SecretProviderWriteError extends Error {
  constructor(
    readonly code: SecretProviderWriteErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SecretProviderWriteError";
  }
}

/** The SecretRef that now reads the written value. */
export type SecretProviderWriteTarget = { source: "store" | "exec"; provider: string; id: string };

function unsupported(provider: string, reason: string): SecretProviderWriteError {
  return new SecretProviderWriteError(
    "SECRET_PROVIDER_WRITE_UNSUPPORTED",
    `Secret provider "${provider}" cannot be written: ${reason}`,
  );
}

function withoutValue(text: string, value: string): string {
  return text.replaceAll(value, "(removed)").trim().slice(0, MAX_WRITE_ERROR_CHARS);
}

/**
 * The command a manual exec provider writes with: its declared `write` entry, run with the
 * provider's own env, passEnv and trustedDirs so it is held to the read command's trust rules.
 */
function manualWriteCommand(
  provider: string,
  providerConfig: ManualExecSecretProviderConfig,
): ManualExecSecretProviderConfig {
  const write = providerConfig.write;
  if (!write) {
    throw unsupported(
      provider,
      `a manual exec provider has no write command. Declare one in secrets.providers.${provider}.write, or write through a store or plugin provider.`,
    );
  }
  return {
    source: "exec",
    command: write.command,
    args: write.args,
    timeoutMs: write.timeoutMs,
    noOutputTimeoutMs: write.noOutputTimeoutMs,
    env: providerConfig.env,
    passEnv: providerConfig.passEnv,
    trustedDirs: providerConfig.trustedDirs,
  };
}

function pluginWriteCommand(params: {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  provider: string;
  providerConfig: Parameters<
    typeof resolveSecretProviderIntegrationWriteConfig
  >[0]["providerConfig"];
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
}): ManualExecSecretProviderConfig {
  const { provider } = params;
  const manifestRegistry =
    params.manifestRegistry ??
    getCurrentPluginMetadataSnapshot({
      config: params.config,
      env: params.env,
      allowWorkspaceScopedSnapshot: true,
    })?.manifestRegistry ??
    loadPluginManifestRegistryCore({ config: params.config, env: params.env });
  const resolved = resolveSecretProviderIntegrationWriteConfig({
    manifestRegistry,
    providerAlias: provider,
    providerConfig: params.providerConfig,
    config: params.config,
    env: params.env,
  });
  if (!resolved.ok) {
    throw unsupported(provider, `${resolved.reason}.`);
  }
  return resolved.providerConfig;
}

async function writeExec(params: {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  provider: string;
  providerConfig: ExecSecretProviderConfig;
  id: string;
  value: string;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
}): Promise<void> {
  const { provider, value } = params;
  if (!isValidExecSecretRefId(params.id)) {
    throw new SecretProviderWriteError(
      "SECRET_PROVIDER_WRITE_INVALID",
      `Secret id is invalid for exec provider "${provider}": ${formatExecSecretRefIdValidationMessage()}`,
    );
  }
  // A disposable update-rehearsal Gateway must never change the serving credentials.
  if (resolveUpdateRehearsalRoot(params.env)) {
    throw unsupported(provider, "exec providers are not written during update rehearsal.");
  }
  const command = isPluginIntegrationSecretProviderConfig(params.providerConfig)
    ? pluginWriteCommand({ ...params, providerConfig: params.providerConfig })
    : manualWriteCommand(provider, params.providerConfig);
  const secureCommandPath = await assertSecureExecCommandPath({
    command: command.command,
    label: `secrets.providers.${provider} write command`,
    trustedDirs: command.trustedDirs,
  });
  const childEnv: NodeJS.ProcessEnv = {};
  for (const key of command.passEnv ?? []) {
    const passed = params.env[key];
    if (passed !== undefined) {
      childEnv[key] = passed;
    }
  }
  Object.assign(childEnv, command.env);
  const timeoutMs = normalizePositiveTimerMs(command.timeoutMs, DEFAULT_EXEC_WRITE_TIMEOUT_MS);
  const result = await runCommandWithTimeout([secureCommandPath, ...(command.args ?? [])], {
    baseEnv: {},
    cwd: path.dirname(secureCommandPath),
    env: childEnv,
    input: JSON.stringify({ protocolVersion: 1, provider, id: params.id, value }),
    killProcessTree: true,
    maxCombinedOutputBytes: EXEC_WRITE_MAX_OUTPUT_BYTES,
    maxOutputBytes: EXEC_WRITE_MAX_OUTPUT_BYTES,
    noOutputTimeoutMs: normalizePositiveTimerMs(command.noOutputTimeoutMs, timeoutMs),
    outputCapture: "head",
    terminateOnOutputLimit: true,
    timeoutMs,
  });
  const failed = (reason: string) =>
    new SecretProviderWriteError(
      "SECRET_PROVIDER_WRITE_FAILED",
      `Secret provider "${provider}" did not write "${params.id}": ${reason}`,
    );
  if (result.termination === "timeout" || result.termination === "no-output-timeout") {
    throw failed(`the write command timed out after ${timeoutMs}ms.`);
  }
  if (result.outputLimitExceeded) {
    throw failed("the write command's output exceeded its limit.");
  }
  // The write command's own output can echo what it was given, so only its exit code is reported.
  if (result.code !== 0) {
    throw failed(`the write command exited with code ${String(result.code)}.`);
  }
  let response: unknown;
  try {
    response = JSON.parse(result.stdout.trim()) as unknown;
  } catch {
    throw failed("the write command returned invalid JSON.");
  }
  if (!isRecord(response) || response.protocolVersion !== 1) {
    throw failed("the write command's response must be an object with protocolVersion 1.");
  }
  if (response.ok === true) {
    return;
  }
  const message =
    isRecord(response.error) && typeof response.error.message === "string"
      ? withoutValue(response.error.message, value)
      : "";
  throw failed(message || "the write command reported a failure.");
}

/**
 * Writes `value` where `{ provider, id }` reads it. Env and file providers are read-only, and an
 * exec provider is writable only through a write command it or its plugin declares.
 */
export async function writeSecretThroughProvider(params: {
  config: OpenClawConfig;
  provider: string;
  id: string;
  value: string;
  env?: NodeJS.ProcessEnv;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  writeStore: (name: string, value: string) => Promise<unknown>;
}): Promise<SecretProviderWriteTarget> {
  const { config, provider, id, value } = params;
  // Registration precedes every check so no failure below can disclose the value downstream.
  registerSecretValueForRedaction(value);
  if (!isValidSecretProviderAlias(provider)) {
    throw new SecretProviderWriteError(
      "SECRET_PROVIDER_WRITE_INVALID",
      `Secret provider alias "${provider}" is invalid.`,
    );
  }
  if (value.length === 0 || Buffer.byteLength(value, "utf8") > MAX_WRITE_VALUE_BYTES) {
    throw new SecretProviderWriteError(
      "SECRET_PROVIDER_WRITE_INVALID",
      `Secret value must be between 1 and ${MAX_WRITE_VALUE_BYTES} UTF-8 bytes.`,
    );
  }
  const providerConfig = config.secrets?.providers?.[provider];
  const source =
    providerConfig?.source ??
    (provider === resolveDefaultSecretProviderAlias(config, "store") ? "store" : undefined);
  if (source === undefined) {
    throw unsupported(provider, "it is not configured in secrets.providers.");
  }
  if (source === "store") {
    if (!ENV_SECRET_REF_ID_RE.test(id)) {
      throw new SecretProviderWriteError(
        "SECRET_PROVIDER_WRITE_INVALID",
        `Secret store names must match ${String(ENV_SECRET_REF_ID_RE)}.`,
      );
    }
    await params.writeStore(id, value);
    return { source, provider, id };
  }
  if (source === "env") {
    throw unsupported(
      provider,
      "an env provider reads the Gateway's environment, which OpenClaw does not write. Set the variable where the Gateway's environment comes from, or write through a store or plugin provider.",
    );
  }
  if (source === "file") {
    throw unsupported(
      provider,
      "a file provider reads a file OpenClaw does not write. Edit that file with its own tool, or write through a store or plugin provider.",
    );
  }
  if (!providerConfig || providerConfig.source !== "exec") {
    throw unsupported(provider, "it is not an exec provider.");
  }
  if (!isPluginIntegrationSecretProviderConfig(providerConfig)) {
    // Refused before the id check, as before a write command could be declared.
    manualWriteCommand(provider, providerConfig);
  }
  await writeExec({
    config,
    env: params.env ?? process.env,
    provider,
    providerConfig,
    id,
    value,
    manifestRegistry: params.manifestRegistry,
  });
  return { source: "exec", provider, id };
}
