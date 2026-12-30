import fs from "node:fs/promises";
import { expect, it, vi } from "vitest";
import {
  createApiKeyCredential as apiKey,
  createAuthProfileStoreFixture,
} from "../agents/auth-profiles/credential-fixtures.test-support.js";
import { noteCommittedSharedAuthStoreOwnership } from "../agents/auth-profiles/path-resolve.js";
import { readPersistedSharedAuthProfileStoreRaw } from "../agents/auth-profiles/sqlite.js";
import { runSecretsCommand } from "../cli/secrets-cli-output.js";
import { createCliTtyMock, getMockCallOutput } from "../cli/test-runtime-capture.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { runSecretsConfigureInteractive } from "./configure.js";
import { SECRETS_PLAN_SHARED_PROTOCOL_VERSION } from "./plan.js";

const prompts = vi.hoisted(() => ({ select: vi.fn(), text: vi.fn(), confirm: vi.fn() }));

// The real `log` stays so the warning keeps its production stderr routing; only
// the interactive prompts are scripted.
vi.mock("@clack/prompts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clack/prompts")>()),
  ...prompts,
}));

it.each(["plaintext", "references", "missing"])(
  "keeps configure JSON output parseable without changing shared credentials (%s)",
  (kind) =>
    withOpenClawTestState({ layout: "home" }, async (state) => {
      await state.writeConfig({});
      const keyRef = { source: "env" as const, provider: "default", id: "OPENAI_API_KEY" };
      const sharedStore = createAuthProfileStoreFixture({
        "openai:ref": { type: "api_key", provider: "openai", keyRef },
        "openai:dollar": apiKey("openai", "$OPENAI_API_KEY"),
        "openai:braced": apiKey("openai", "${OPENAI_API_KEY}"),
        ...(kind === "plaintext"
          ? {
              "openai:plaintext": apiKey("openai", "synthetic-plaintext-value"),
              "openai:residue": {
                ...apiKey("openai", "synthetic-residue-value"),
                keyRef,
              },
            }
          : {}),
      });
      noteCommittedSharedAuthStoreOwnership({ location: "state-db" }, state.env);
      if (kind !== "missing") {
        const { db } = openOpenClawStateDatabase({ env: state.env });
        try {
          db.prepare(
            "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, 1)",
          ).run("authProfiles.store", JSON.stringify(sharedStore));
        } finally {
          closeOpenClawStateDatabaseForTest();
        }
      }
      vi.stubEnv("OPENAI_API_KEY", "fake-output-env-value"); // pragma: allowlist secret
      for (const prompt of Object.values(prompts)) {
        prompt.mockReset();
      }
      if (kind === "plaintext") {
        prompts.select
          .mockImplementationOnce(({ options }) => {
            const wanted = options.find(
              (option: { value: { path?: string } | string }) =>
                typeof option.value !== "string" &&
                option.value.path === "profiles.openai:plaintext.key",
            );
            if (!wanted) {
              throw new Error(
                "expected a shared-store candidate for profiles.openai:plaintext.key",
              );
            }
            return wanted.value;
          })
          .mockResolvedValueOnce("env");
        prompts.text.mockResolvedValueOnce("default").mockResolvedValueOnce("OPENAI_API_KEY");
        prompts.confirm.mockResolvedValueOnce(false);
      } else {
        // Reference-only shared profiles are still offered; the operator cancels.
        prompts.select.mockResolvedValueOnce(Symbol("cancel"));
      }
      const configBefore = await fs.readFile(state.configPath, "utf8");
      const ttyMock = createCliTtyMock([process.stdin]);
      using output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      using errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const run = () =>
        runSecretsCommand(
          true,
          () => runSecretsConfigureInteractive({ skipProviderSetup: true }),
          () => expect.fail("JSON failures must not use the human renderer."),
          1,
        );
      try {
        ttyMock.set(true);
        if (kind === "plaintext") {
          await run();
        } else {
          await expect(run()).rejects.toMatchObject({ code: 1 });
        }
      } finally {
        ttyMock.restore();
        vi.unstubAllEnvs();
      }

      const stdout = getMockCallOutput(output);
      const stderr = getMockCallOutput(errors);
      if (kind === "plaintext") {
        const parsed = JSON.parse(stdout) as {
          plan: { protocolVersion: number; targets: Array<Record<string, unknown>> };
        };
        // Shared ownership must travel under the revision released readers reject.
        expect(parsed.plan.protocolVersion).toBe(SECRETS_PLAN_SHARED_PROTOCOL_VERSION);
        expect(parsed.plan.targets).toEqual([
          expect.objectContaining({
            type: "auth-profiles.api_key.key",
            path: "profiles.openai:plaintext.key",
            authProfileStore: "shared",
            ref: keyRef,
          }),
        ]);
        expect(stderr).toContain("2 plaintext credential(s)");
        expect(stderr).toContain("explicit shared owner");
        expect(stdout).not.toContain("plaintext credential(s)");
      } else {
        expect(JSON.parse(stdout)).toEqual({
          ok: false,
          error: {
            type: "cli_error",
            message:
              kind === "missing"
                ? "No configurable secret-bearing fields found for this agent scope."
                : "Secrets configure cancelled.",
          },
        });
        expect(stderr).not.toContain("Shared auth-profile store");
      }
      expect(readPersistedSharedAuthProfileStoreRaw(state.env)).toEqual(
        kind === "missing" ? null : sharedStore,
      );
      expect(`${stdout}${stderr}`).not.toContain("synthetic-plaintext-value");
      expect(`${stdout}${stderr}`).not.toContain("synthetic-residue-value");
      expect(await fs.readFile(state.configPath, "utf8")).toBe(configBefore);
    }),
);
