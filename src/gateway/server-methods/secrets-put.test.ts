import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  writeEntry: vi.fn(async () => "secret"),
  purgeEntries: vi.fn(async () => 0),
  getSnapshot: vi.fn(
    () =>
      ({
        sourceConfig: { secrets: { providers: { vars: { source: "env" } } } },
        authStores: [],
      }) as unknown,
  ),
}));

vi.mock("../../secrets/runtime-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../secrets/runtime-state.js")>()),
  getActiveSecretsRuntimeSnapshotState: mocks.getSnapshot,
}));

// mock-isolation: Observe the store write without opening the real secret database.
vi.mock("../../secrets/store/secret-store.js", () => {
  class SecretStoreValidationError extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
      this.name = "SecretStoreValidationError";
    }
  }
  return {
    deleteSecretStoreEntry: vi.fn(),
    listSecretStoreEntries: vi.fn(() => []),
    purgeExpiredSecretStoreEntries: mocks.purgeEntries,
    SecretStoreValidationError,
    writeSecretStoreEntry: mocks.writeEntry,
    writeSecretStoreEntries: vi.fn(),
    updateSecretStoreAllowedHosts: vi.fn(),
  };
});

import { isSecretValueRegisteredForRedaction } from "../../logging/secret-redaction-registry.js";
import { createSecretsHandlers, createSecretStoreWriteService } from "./secrets.js";

const value = "synthetic-put-credential-value";

function createHandlers() {
  const log = { warn: vi.fn(), debug: vi.fn() };
  const reloadSecrets = vi.fn(async () => ({ warningCount: 0 }));
  const storeWriteService = createSecretStoreWriteService({ reloadSecrets, log });
  return {
    log,
    handlers: createSecretsHandlers({
      reloadSecrets,
      storeWriteService,
      resolveSecrets: vi.fn(),
      log,
    }),
  };
}

async function put(
  handlers: ReturnType<typeof createSecretsHandlers>,
  requestParams: Record<string, unknown>,
) {
  const respond = vi.fn();
  await expectDefined(
    handlers["secrets.put"],
    "secrets.put handler",
  )({
    req: { type: "req", id: "put-1", method: "secrets.put" },
    params: requestParams,
    client: {
      connect: {
        minProtocol: 1,
        maxProtocol: 1,
        client: { id: "cli", version: "test", platform: "linux", mode: "cli" },
        role: "operator",
        scopes: ["operator.admin"],
      },
    } as never,
    isWebchatConnect: () => false,
    respond: respond as never,
    context: {} as never,
  });
  return respond;
}

beforeEach(() => {
  mocks.writeEntry.mockClear();
});

describe("secrets.put", () => {
  it("writes a store provider value as a secret entry", async () => {
    const { handlers } = createHandlers();
    const respond = await put(handlers, { provider: "default", id: "CUATE_TOKEN", value });
    expect(mocks.writeEntry).toHaveBeenCalledWith(
      expect.objectContaining({ name: "CUATE_TOKEN", value, kind: "secret" }),
    );
    expect(respond).toHaveBeenCalledWith(true, {
      ok: true,
      source: "store",
      provider: "default",
      id: "CUATE_TOKEN",
      reloaded: false,
    });
    expect(isSecretValueRegisteredForRedaction(value)).toBe(true);
  });

  it("refuses a provider that cannot be written, without the value", async () => {
    const { handlers, log } = createHandlers();
    const respond = await put(handlers, { provider: "vars", id: "CUATE_TOKEN", value });
    expect(mocks.writeEntry).not.toHaveBeenCalled();
    const [ok, payload, error] = respond.mock.calls[0] ?? [];
    expect(ok).toBe(false);
    expect(payload).toBeUndefined();
    expect(error).toMatchObject({ code: "INVALID_REQUEST" });
    expect(String((error as { message?: string }).message)).toMatch(/environment/u);
    expect(JSON.stringify([respond.mock.calls, log.warn.mock.calls])).not.toContain(value);
  });

  it("rejects params that carry no value", async () => {
    const { handlers } = createHandlers();
    const respond = await put(handlers, { provider: "default", id: "CUATE_TOKEN" });
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(mocks.writeEntry).not.toHaveBeenCalled();
  });
});
