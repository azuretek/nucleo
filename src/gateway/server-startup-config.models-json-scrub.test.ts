import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.js";
import { NON_ENV_SECRETREF_MARKER } from "../secrets/provider-credential-values.js";
import { clearSecretsRuntimeSnapshotState } from "../secrets/runtime-state.js";
import type { PreparedSecretsRuntimeSnapshot } from "../secrets/runtime.js";
import { createRuntimeSecretsActivator } from "./server-startup-config.js";
import { makePreparedSecretsSnapshot } from "./server-startup-config.test-support.js";

type PrepareSnapshot = typeof import("../secrets/runtime.js").prepareSecretsRuntimeSnapshot;

const STALE = "sk-stale-plaintext-6e21"; // pragma: allowlist secret
const LOCAL = "local-plaintext-key-3a90"; // pragma: allowlist secret
const roots: string[] = [];

afterEach(async () => {
  clearSecretsRuntimeSnapshotState();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

function provider(apiKey: unknown) {
  return {
    baseUrl: "https://api.example.test/v1",
    api: "anthropic-messages",
    models: [{ id: "paid-model", name: "Paid model" }],
    apiKey,
  };
}

const config = {
  gateway: { auth: { mode: "token", token: "startup-test-token" } },
  models: {
    providers: {
      paid: provider({ source: "exec", provider: "vault", id: "paid/credential" }),
      local: provider(LOCAL),
    },
  },
} as unknown as OpenClawConfig;

async function seed() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-models-scrub-"));
  roots.push(root);
  const env = { HOME: root, OPENCLAW_STATE_DIR: path.join(root, "state") };
  const agentDir = path.join(env.OPENCLAW_STATE_DIR, "agents", "main", "agent");
  await fs.mkdir(agentDir, { recursive: true });
  const modelsPath = path.join(agentDir, "models.json");
  const stale = { providers: { paid: provider(STALE), local: provider(LOCAL) } };
  await fs.writeFile(modelsPath, `${JSON.stringify(stale, null, 2)}\n`, { mode: 0o600 });
  const activate = createRuntimeSecretsActivator({
    logSecrets: { info: vi.fn(), warn: vi.fn() },
    emitStateEvent: vi.fn(),
    prepareRuntimeSecretsSnapshot: vi.fn<PrepareSnapshot>(async ({ config: source }) =>
      makePreparedSecretsSnapshot(source),
    ),
    activateRuntimeSecretsSnapshot: vi.fn<(snapshot: PreparedSecretsRuntimeSnapshot) => void>(),
  });
  return { activate, env, modelsPath };
}

it.each(["startup", "reload"] as const)(
  "replaces a stored key with its SecretRef marker when the %s snapshot activates",
  async (reason) => {
    const { activate, env, modelsPath } = await seed();
    await activate(config, { reason, activate: true, env });

    const raw = await fs.readFile(modelsPath, "utf8");
    expect(raw).not.toContain(STALE);
    const { providers } = JSON.parse(raw);
    expect(providers.paid.apiKey).toBe(NON_ENV_SECRETREF_MARKER);
    expect(providers.paid.models).toEqual([{ id: "paid-model", name: "Paid model" }]);
    expect(providers.local.apiKey).toBe(LOCAL);
    expect((await fs.stat(modelsPath)).mode & 0o777).toBe(0o600);
  },
);

it("leaves models.json alone for a preparation that does not activate", async () => {
  const { activate, env, modelsPath } = await seed();
  const before = await fs.readFile(modelsPath, "utf8");
  await activate(config, { reason: "reload", activate: false, env });
  expect(await fs.readFile(modelsPath, "utf8")).toBe(before);
});
