import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../../test/helpers/temp-dir.js";
import { createAuthProfileStoreFixture } from "../agents/auth-profiles/credential-fixtures.test-support.js";
import { noteCommittedSharedAuthStoreOwnership } from "../agents/auth-profiles/path-resolve.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { configureCandidateKey, type ConfigureCandidate } from "./configure-plan.js";
import { createPluginSecretProviderFixture } from "./plugin-secret-provider.test-support.js";

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  text: vi.fn(),
  confirm: vi.fn(),
  warn: vi.fn(),
  io: vi.fn(),
  auth: vi.fn(),
  sharedAuth: vi.fn(),
  plugins: vi.fn(),
  apply: vi.fn(),
}));
const tempDirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDirs(tempDirs);
});

vi.mock("@clack/prompts", () => ({
  confirm: mocks.confirm,
  select: mocks.select,
  text: mocks.text,
  log: { warn: mocks.warn },
}));

// mock-isolation: Interactive configuration reads a synthetic snapshot, never the operator's config.
vi.mock("./config-io.js", () => ({ createSecretsConfigIO: mocks.io }));
// mock-isolation: Configure cases script the agent and shared store contents per scenario.
vi.mock("../agents/auth-profiles/persisted.js", () => ({
  loadPersistedAuthProfileStore: mocks.auth,
  loadPersistedSharedAuthProfileStore: mocks.sharedAuth,
}));

// mock-isolation: Preset discovery uses only the fixture manifest registry.
vi.mock("../plugins/manifest-registry.js", () => ({
  loadPluginManifestRegistryCore: mocks.plugins,
}));

// mock-isolation: Plan construction records apply options without writing config or executing providers.
vi.mock("./apply.js", () => ({ runSecretsApply: mocks.apply }));

const { runSecretsConfigureInteractive } = await import("./configure.js");

/**
 * Writes the canonical shared auth-profile row under state-db ownership, the
 * shape the shared-store doctor migration commits, so the plaintext counter
 * reads the same raw row configure warns about.
 */
function writeSharedAuthProfileStoreRaw(env: NodeJS.ProcessEnv, payload: unknown): void {
  noteCommittedSharedAuthStoreOwnership({ location: "state-db" }, env);
  const { db } = openOpenClawStateDatabase({ env });
  try {
    db.prepare(
      "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, 1)",
    ).run("authProfiles.store", JSON.stringify(payload));
  } finally {
    closeOpenClawStateDatabaseForTest();
  }
}

/** Picks the first offered candidate matching the predicate, failing loudly when none is offered. */
function pickCandidate(predicate: (candidate: ConfigureCandidate) => boolean, what: string) {
  return ({ options }: { options: Array<{ value: string | ConfigureCandidate }> }) => {
    const wanted = options.find(
      (option) => typeof option.value !== "string" && predicate(option.value),
    );
    if (!wanted) {
      throw new Error(`expected a shared-store candidate for ${what}`);
    }
    return wanted.value;
  };
}

/** The options of the first picker prompt, or none when it was never shown. */
function offeredOptions(): Array<{ value: string | ConfigureCandidate }> {
  const call = mocks.select.mock.calls[0]?.[0] as
    | { options: Array<{ value: string | ConfigureCandidate }> }
    | undefined;
  return call?.options ?? [];
}

beforeEach(() => {
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  for (const mock of Object.values(mocks)) {
    mock.mockReset();
  }
  mocks.io.mockReturnValue({
    readConfigFileSnapshotForWrite: async () => ({
      snapshot: { valid: true, config: {}, resolved: {} },
    }),
  });
  mocks.sharedAuth.mockReturnValue(null);
  mocks.plugins.mockReturnValue({ diagnostics: [], plugins: [] });
  mocks.apply.mockResolvedValue({});
});

it("does not load auth-profiles when running providers-only", async () => {
  mocks.select.mockResolvedValue("continue");
  await expect(runSecretsConfigureInteractive({ providersOnly: true })).rejects.toThrow(
    "No secrets changes were selected.",
  );
});

it.each(["", "ops 中文"])(
  "rejects --agent %j instead of configuring another agent's credentials",
  async (agentId) => {
    mocks.io.mockReturnValue({
      readConfigFileSnapshotForWrite: async () => ({
        snapshot: { valid: true, config: { agents: { entries: { ops: {} } } }, resolved: {} },
      }),
    });
    await expect(
      runSecretsConfigureInteractive({ skipProviderSetup: true, agentId }),
    ).rejects.toThrow(`Unknown agent id "${agentId}". Known agents: ops.`);
    expect(mocks.auth).not.toHaveBeenCalled();
  },
);

it("adds a plugin preset provider through providers-only configure", async () => {
  const { rootDir, manifestRegistry } = createPluginSecretProviderFixture();
  tempDirs.push(rootDir);
  mocks.select.mockResolvedValueOnce("preset");
  mocks.select.mockImplementationOnce(({ options }) => options[0].value);
  mocks.select.mockResolvedValueOnce("continue");
  mocks.plugins.mockReturnValue(manifestRegistry);

  const vault = {
    source: "exec",
    pluginIntegration: { pluginId: "vault-secrets", integrationId: "vault" },
  };
  const result = await runSecretsConfigureInteractive({ providersOnly: true });
  expect([result.plan.targets, result.plan.providerUpserts?.vault]).toEqual([[], vault]);
  expect(mocks.apply).toHaveBeenCalledWith(
    expect.objectContaining({ write: false, allowExec: false }),
  );
  expect(mocks.auth).not.toHaveBeenCalled();
});

it("offers shared-store candidates that carry the explicit shared owner", async () => {
  // The shared row holds plaintext under state-db ownership while the agent
  // store is empty, the shape where the shared row is the effective runtime
  // credential. The second profile keeps `key` beside a `keyRef`, which the
  // normalized loader drops, so only the raw row still shows that plaintext.
  vi.stubEnv("OPENCLAW_STATE_DIR", makeTempDir(tempDirs, "openclaw-secrets-configure-"));
  vi.stubEnv("OPENAI_API_KEY", "fake-test-env-value"); // pragma: allowlist secret
  const env = process.env;
  const sharedStore = createAuthProfileStoreFixture({
    "openai:shared": {
      type: "api_key",
      provider: "openai",
      key: "synthetic-shared-value", // pragma: allowlist secret
    },
    "openai:plaintext-with-ref": {
      type: "api_key",
      provider: "openai",
      key: "synthetic-residue-value", // pragma: allowlist secret
      keyRef: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
    },
  });
  writeSharedAuthProfileStoreRaw(env, sharedStore);
  mocks.auth.mockReturnValue(createAuthProfileStoreFixture({}));
  mocks.sharedAuth.mockReturnValue(sharedStore);
  mocks.select
    .mockImplementationOnce(
      pickCandidate((c) => c.path === "profiles.openai:shared.key", "profiles.openai:shared.key"),
    )
    .mockResolvedValueOnce("env");
  mocks.text.mockResolvedValueOnce("default").mockResolvedValueOnce("OPENAI_API_KEY");
  mocks.confirm.mockResolvedValueOnce(false);

  const result = await runSecretsConfigureInteractive({ skipProviderSetup: true });

  expect(result.plan.targets).toEqual([
    expect.objectContaining({
      type: "auth-profiles.api_key.key",
      path: "profiles.openai:shared.key",
      agentId: "main",
      authProfileStore: "shared",
      ref: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
    }),
  ]);
  expect(mocks.apply).toHaveBeenCalledWith(
    expect.objectContaining({ plan: result.plan, write: false }),
  );
  expect(mocks.warn).toHaveBeenCalledTimes(1);
  const message = String(mocks.warn.mock.calls[0]?.[0] ?? "");
  expect(message).toContain("2 plaintext credential(s)");
  expect(message).toContain("explicit shared owner");
});

it("offers shared candidates when ownership is only persisted, as in a cold CLI process", async () => {
  // Only the persisted auth.sharedStore row names the owner; nothing primed the
  // process cache. Configure must still offer the shared row it warns about.
  vi.stubEnv("OPENCLAW_STATE_DIR", makeTempDir(tempDirs, "openclaw-secrets-configure-"));
  const sharedStore = createAuthProfileStoreFixture({
    "openai:shared": {
      type: "api_key",
      provider: "openai",
      key: "synthetic-shared-value", // pragma: allowlist secret
    },
  });
  const { db } = openOpenClawStateDatabase({ env: process.env });
  try {
    const insert = db.prepare(
      "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, 1)",
    );
    insert.run("auth.sharedStore", JSON.stringify({ location: "state-db" }));
    insert.run("authProfiles.store", JSON.stringify(sharedStore));
  } finally {
    closeOpenClawStateDatabaseForTest();
  }
  mocks.auth.mockReturnValue(createAuthProfileStoreFixture({}));
  mocks.sharedAuth.mockReturnValue(sharedStore);
  mocks.select.mockResolvedValueOnce(Symbol("cancel"));

  await expect(runSecretsConfigureInteractive({ skipProviderSetup: true })).rejects.toThrow(
    "Secrets configure cancelled.",
  );
  const offered = offeredOptions().flatMap((option) =>
    typeof option.value === "string" ? [] : [configureCandidateKey(option.value)],
  );
  expect(offered).toContain("auth-profiles:shared:profiles.openai:shared.key");
});

it("selects the shared entry when the agent is also named shared", async () => {
  // Agent and shared candidates for one profile path must keep distinct picker
  // keys; a shared key would resolve the shared pick to the agent candidate.
  vi.stubEnv("OPENCLAW_STATE_DIR", makeTempDir(tempDirs, "openclaw-secrets-configure-"));
  vi.stubEnv("OPENAI_API_KEY", "fake-test-env-value"); // pragma: allowlist secret
  const env = process.env;
  const profile = createAuthProfileStoreFixture({
    "openai:default": {
      type: "api_key",
      provider: "openai",
      key: "synthetic-shared-value", // pragma: allowlist secret
    },
  });
  writeSharedAuthProfileStoreRaw(env, profile);
  mocks.auth.mockReturnValue(profile);
  mocks.sharedAuth.mockReturnValue(profile);
  mocks.io.mockReturnValue({
    readConfigFileSnapshotForWrite: async () => ({
      snapshot: {
        valid: true,
        config: { agents: { list: [{ id: "main", default: true }, { id: "shared" }] } },
        resolved: {},
      },
    }),
  });
  mocks.select
    .mockImplementationOnce(
      pickCandidate((c) => c.authProfileStore === "shared", "the shared owner"),
    )
    .mockResolvedValueOnce("env");
  mocks.text.mockResolvedValueOnce("default").mockResolvedValueOnce("OPENAI_API_KEY");
  mocks.confirm.mockResolvedValueOnce(false);

  const result = await runSecretsConfigureInteractive({
    skipProviderSetup: true,
    agentId: "shared",
  });

  const offered = offeredOptions().map((option) =>
    typeof option.value === "string" ? option.value : configureCandidateKey(option.value),
  );
  expect(offered).toEqual(
    expect.arrayContaining([
      "auth-profiles:agent:shared:profiles.openai:default.key",
      "auth-profiles:shared:profiles.openai:default.key",
    ]),
  );
  expect(result.plan.targets).toEqual([
    expect.objectContaining({
      path: "profiles.openai:default.key",
      agentId: "shared",
      authProfileStore: "shared",
    }),
  ]);
});
