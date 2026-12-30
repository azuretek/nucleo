import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isSecretValueRegisteredForRedaction } from "../logging/secret-redaction-registry.js";
import { normalizeManifestSecretProviderIntegrations } from "../plugins/manifest-model-provider-normalizers.js";
import { createPluginSecretProviderFixture } from "./plugin-secret-provider.test-support.js";
import { writeSecretThroughProvider as writeDirect } from "./provider-write.js";
import { withSecureTestNodeExecPath } from "./test-node-command.test-support.js";

const writeSecretThroughProvider = (params: Parameters<typeof writeDirect>[0]) =>
  withSecureTestNodeExecPath(() => writeDirect(params));

const value = "synthetic-written-credential-value";
const fixtureRoots: string[] = [];

afterEach(() => {
  for (const root of fixtureRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writableFixture(reply: string[], options: { declareWrite?: boolean } = {}) {
  const fixture = createPluginSecretProviderFixture();
  fixtureRoots.push(fixture.rootDir);
  const receiptPath = path.join(fixture.rootDir, "receipt.json");
  const writerPath = path.join(fixture.rootDir, "write.mjs");
  fs.writeFileSync(
    writerPath,
    [
      "import fs from 'node:fs';",
      "import process from 'node:process';",
      "let input = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => input += chunk);",
      "process.stdin.on('end', () => {",
      `  fs.writeFileSync(${JSON.stringify(receiptPath)}, JSON.stringify({ argv: process.argv.slice(2), input: JSON.parse(input) }));`,
      ...reply,
      "});",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.chmodSync(writerPath, 0o600);
  const integration = expectDefined(
    fixture.manifestRegistry.plugins[0]?.secretProviderIntegrations?.vault,
    "vault integration",
  );
  if (options.declareWrite !== false) {
    integration.write = { args: ["./write.mjs", "--mode", "put"] };
  }
  return {
    ...fixture,
    receipt: () =>
      JSON.parse(fs.readFileSync(receiptPath, "utf8")) as { argv: string[]; input: unknown },
  };
}

describe("writeSecretThroughProvider", () => {
  it("writes the built-in default store provider through the shared store", async () => {
    const writeStore = vi.fn(async () => {});
    await expect(
      writeSecretThroughProvider({
        config: {},
        provider: "default",
        id: "CUATE_TOKEN",
        value,
        writeStore,
      }),
    ).resolves.toEqual({ source: "store", provider: "default", id: "CUATE_TOKEN" });
    expect(writeStore).toHaveBeenCalledWith("CUATE_TOKEN", value);
    expect(isSecretValueRegisteredForRedaction(value)).toBe(true);
  });

  it("writes a configured store alias through the shared store", async () => {
    const writeStore = vi.fn(async () => {});
    const config: OpenClawConfig = { secrets: { providers: { team: { source: "store" } } } };
    await expect(
      writeSecretThroughProvider({
        config,
        provider: "team",
        id: "CUATE_HOOK_KEY",
        value,
        writeStore,
      }),
    ).resolves.toEqual({ source: "store", provider: "team", id: "CUATE_HOOK_KEY" });
    expect(writeStore).toHaveBeenCalledWith("CUATE_HOOK_KEY", value);
  });

  it("refuses a store id the store cannot hold before writing", async () => {
    const writeStore = vi.fn(async () => {});
    await expect(
      writeSecretThroughProvider({
        config: {},
        provider: "default",
        id: "cuate-token",
        value,
        writeStore,
      }),
    ).rejects.toThrow(/store/u);
    expect(writeStore).not.toHaveBeenCalled();
  });

  it("hands the value to a plugin integration's write command on stdin only", async () => {
    const fixture = writableFixture([
      "  process.stdout.write(JSON.stringify({ protocolVersion: 1, ok: true }));",
    ]);
    const writeStore = vi.fn(async () => {});
    await expect(
      writeSecretThroughProvider({
        config: fixture.config,
        manifestRegistry: fixture.manifestRegistry,
        provider: "vault",
        id: "Automation/Cuate/token",
        value,
        writeStore,
      }),
    ).resolves.toEqual({ source: "exec", provider: "vault", id: "Automation/Cuate/token" });
    const receipt = fixture.receipt();
    expect(receipt.input).toEqual({
      protocolVersion: 1,
      provider: "vault",
      id: "Automation/Cuate/token",
      value,
    });
    expect(receipt.argv).toEqual(["--mode", "put"]);
    expect(writeStore).not.toHaveBeenCalled();
  });

  it("reports a write the integration refused without repeating the value", async () => {
    const fixture = writableFixture([
      `  process.stdout.write(JSON.stringify({ protocolVersion: 1, ok: false, error: { message: "vault refused " + JSON.parse(input).value } }));`,
    ]);
    const failure = await writeSecretThroughProvider({
      config: fixture.config,
      manifestRegistry: fixture.manifestRegistry,
      provider: "vault",
      id: "Automation/Cuate/token",
      value,
      writeStore: vi.fn(),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("vault refused");
    expect((failure as Error).message).not.toContain(value);
  });

  it("reports a failed write command without its output", async () => {
    const fixture = writableFixture([
      "  process.stderr.write(JSON.parse(input).value);",
      "  process.stdout.write(JSON.parse(input).value);",
      "  process.exitCode = 3;",
    ]);
    const failure = await writeSecretThroughProvider({
      config: fixture.config,
      manifestRegistry: fixture.manifestRegistry,
      provider: "vault",
      id: "Automation/Cuate/token",
      value,
      writeStore: vi.fn(),
    }).catch((error: unknown) => error);
    expect((failure as Error).message).toMatch(/exited with code 3/u);
    expect((failure as Error).message).not.toContain(value);
  });

  it("refuses a plugin integration that declares no write command", async () => {
    const fixture = writableFixture([], { declareWrite: false });
    await expect(
      writeSecretThroughProvider({
        config: fixture.config,
        manifestRegistry: fixture.manifestRegistry,
        provider: "vault",
        id: "Automation/Cuate/token",
        value,
        writeStore: vi.fn(),
      }),
    ).rejects.toThrow(/does not declare a write command/u);
    expect(fs.existsSync(path.join(fixture.rootDir, "receipt.json"))).toBe(false);
  });

  it.each([
    ["an env provider", { source: "env" }, /environment/u],
    ["a file provider", { source: "file", path: "/tmp/openclaw-secrets.json" }, /file/u],
    [
      "a manual exec provider",
      { source: "exec", command: "/usr/bin/true" },
      /manual exec provider/u,
    ],
  ] as const)("refuses %s with a reason", async (_name, providerConfig, reason) => {
    const writeStore = vi.fn(async () => {});
    const config = { secrets: { providers: { target: providerConfig } } } as OpenClawConfig;
    const failure = await writeSecretThroughProvider({
      config,
      provider: "target",
      id: "CUATE_TOKEN",
      value,
      writeStore,
    }).catch((error: unknown) => error);
    expect((failure as Error).message).toMatch(reason);
    expect((failure as Error).message).not.toContain(value);
    expect(writeStore).not.toHaveBeenCalled();
  });

  it("refuses a provider alias that is not configured", async () => {
    await expect(
      writeSecretThroughProvider({
        config: {},
        provider: "missing",
        id: "CUATE_TOKEN",
        value,
        writeStore: vi.fn(),
      }),
    ).rejects.toThrow(/not configured/u);
  });

  it("reads the write command a plugin manifest declares", () => {
    expect(
      normalizeManifestSecretProviderIntegrations({
        vault: {
          source: "exec",
          command: "${node}",
          args: ["./resolve.js"],
          write: { args: ["./resolve.js", "--write"], timeoutMs: 1000 },
        },
      })?.vault?.write,
    ).toEqual({ args: ["./resolve.js", "--write"], timeoutMs: 1000 });
  });
});
