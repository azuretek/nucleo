import type { Command } from "commander";
import type { SecretsPutResult } from "../../packages/gateway-protocol/src/schema/secrets.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { danger } from "../globals.js";
import { formatErrorMessage } from "../infra/errors.js";
import { Utf8InputError } from "../infra/utf8-input.js";
import { defaultRuntime } from "../runtime.js";
import { formatDocsHelp } from "./help-format.js";
import { runWithLocalStateOwner } from "./local-state-owner.js";
import { runSecretsCommand } from "./secrets-cli-output.js";

type PutOptions = { provider: string; json?: boolean };

function exitCodeFor(error: unknown): number {
  const named = error as { name?: string; code?: string };
  if (error instanceof Utf8InputError || named?.name === "SecretStoreValidationError") {
    return 2;
  }
  if (
    named?.name === "SecretProviderWriteError" &&
    (named.code === "SECRET_PROVIDER_WRITE_INVALID" ||
      named.code === "SECRET_PROVIDER_WRITE_UNSUPPORTED")
  ) {
    return 2;
  }
  return 1;
}

export function registerSecretPutCli(secrets: Command): void {
  secrets
    .command("put <ID>")
    .description(
      "Write one secret through a configured provider; the value is read from standard input",
    )
    .requiredOption(
      "--provider <alias>",
      "Provider alias from secrets.providers, or the store default",
    )
    .option("--json", "Output JSON", false)
    .addHelpText("after", () => formatDocsHelp("/cli/secrets"))
    .action(async (id: string, options: PutOptions) => {
      await runSecretsCommand(
        options.json,
        async () => {
          // The value never travels as an argument: it is read from a pipe, or a no-echo prompt.
          const value = await (await import("./secrets-store-input.js")).readSecretStoreInput();
          const provider = options.provider;
          const result = await runWithLocalStateOwner<SecretsPutResult>({
            method: "secrets.put",
            params: { provider, id, value },
            target: `${provider}:${id}`,
            recoveryCommand: "openclaw secrets audit",
            runLocal: async ({ env, config, assertCurrent }) => {
              const [{ writeSecretThroughProvider }, { writeSecretStoreEntry }] = await Promise.all(
                [
                  import("../secrets/provider-write.js"),
                  import("../secrets/store/secret-store.js"),
                ],
              );
              const target = await writeSecretThroughProvider({
                config,
                env,
                provider,
                id,
                value,
                writeStore: (name, storeValue) =>
                  writeSecretStoreEntry({
                    scope: { kind: "team" },
                    name,
                    value: storeValue,
                    kind: "secret",
                    updatedBy: "cli",
                    database: { env },
                    assertCurrent,
                  }),
              });
              return { ok: true, ...target, reloaded: false };
            },
          });
          if (!options.json) {
            defaultRuntime.log(
              terminalText`Wrote ${id} through provider ${provider} (${result.source}).${
                result.reloaded ? " The Gateway refreshed the references that read it." : ""
              }`,
            );
          }
          return result;
        },
        (error) => defaultRuntime.error(danger(terminalText`${formatErrorMessage(error)}`)),
        (error) => ({ error, exitCode: exitCodeFor(error) }),
      );
    });
}
