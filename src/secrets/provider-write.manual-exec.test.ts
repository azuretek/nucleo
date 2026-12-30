import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectConfigSecretProviderErrors } from "../cli/config-cli-validation.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { validateConfigObjectRaw } from "../config/validation.js";
import { buildUpdateRehearsalPathEnv } from "../infra/update-rehearsal-paths.js";
import { buildUpdateDoctorEnv } from "../infra/update-runner-doctor.js";
import { isSecretValueRegisteredForRedaction } from "../logging/secret-redaction-registry.js";
import { writeSecretThroughProvider } from "./provider-write.js";

const value = "synthetic-manual-exec-written-value";
const id = "Automation/Service/credential";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** A private directory holding an executable Node write command that records what it was given. */
function writeCommandFixture(reply: string[]) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-manual-exec-write-"));
  roots.push(rootDir);
  fs.chmodSync(rootDir, 0o700);
  const receiptPath = path.join(rootDir, "receipt.json");
  const commandPath = path.join(rootDir, "write-secret");
  fs.writeFileSync(
    commandPath,
    [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      "let input = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => input += chunk);",
      "process.stdin.on('end', () => {",
      `  fs.writeFileSync(${JSON.stringify(receiptPath)}, JSON.stringify({ argv: process.argv.slice(2), input: JSON.parse(input), env: process.env }));`,
      ...reply,
      "});",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  return {
    rootDir,
    commandPath,
    ran: () => fs.existsSync(receiptPath),
    receipt: () =>
      JSON.parse(fs.readFileSync(receiptPath, "utf8")) as {
        argv: string[];
        input: unknown;
        env: Record<string, string>;
      },
  };
}

const ok = ["  process.stdout.write(JSON.stringify({ protocolVersion: 1, ok: true }));"];

function manualConfig(provider: Record<string, unknown>): OpenClawConfig {
  return {
    secrets: {
      providers: {
        vault: { source: "exec", command: "/usr/local/bin/vault-resolver", ...provider },
      },
    },
  } as OpenClawConfig;
}

function write(config: OpenClawConfig, env: NodeJS.ProcessEnv = {}) {
  return writeSecretThroughProvider({
    config,
    provider: "vault",
    id,
    value,
    env,
    writeStore: vi.fn(async () => {}),
  });
}

describe.skipIf(process.platform === "win32")("manual exec provider writes", () => {
  it("hands the value to the declared write command on stdin only", async () => {
    const fixture = writeCommandFixture(ok);
    const config = manualConfig({
      passEnv: ["SAMPLE_PASSED"],
      env: { SAMPLE_FIXED: "fixed" },
      write: { command: fixture.commandPath, args: ["--write", "--profile", "prod"] },
    });
    await expect(
      write(config, { SAMPLE_PASSED: "passed", SAMPLE_NOT_PASSED: "kept-back" }),
    ).resolves.toEqual({ source: "exec", provider: "vault", id });
    const receipt = fixture.receipt();
    expect(receipt.input).toEqual({ protocolVersion: 1, provider: "vault", id, value });
    expect(receipt.argv).toEqual(["--write", "--profile", "prod"]);
    expect(receipt.argv.join(" ")).not.toContain(value);
    expect(receipt.env.SAMPLE_PASSED).toBe("passed");
    expect(receipt.env.SAMPLE_FIXED).toBe("fixed");
    expect(receipt.env.SAMPLE_NOT_PASSED).toBeUndefined();
    expect(isSecretValueRegisteredForRedaction(value)).toBe(true);
  });

  it("reports a write the command refused without repeating the value", async () => {
    const fixture = writeCommandFixture([
      `  process.stdout.write(JSON.stringify({ protocolVersion: 1, ok: false, error: { message: "vault refused " + JSON.parse(input).value } }));`,
    ]);
    const failure = await write(manualConfig({ write: { command: fixture.commandPath } })).catch(
      (error: unknown) => error,
    );
    expect((failure as Error).message).toContain("vault refused");
    expect((failure as Error).message).not.toContain(value);
  });

  it("reports a failed write command by its exit code only", async () => {
    const fixture = writeCommandFixture([
      "  process.stderr.write(JSON.parse(input).value);",
      "  process.stdout.write(JSON.parse(input).value);",
      "  process.exitCode = 3;",
    ]);
    const failure = await write(manualConfig({ write: { command: fixture.commandPath } })).catch(
      (error: unknown) => error,
    );
    expect((failure as Error).message).toMatch(/exited with code 3/u);
    expect((failure as Error).message).not.toContain(value);
  });

  it("refuses a group-writable write command without running it", async () => {
    const fixture = writeCommandFixture(ok);
    fs.chmodSync(fixture.commandPath, 0o770);
    await expect(write(manualConfig({ write: { command: fixture.commandPath } }))).rejects.toThrow(
      /write command permissions are too open/u,
    );
    expect(fixture.ran()).toBe(false);
  });

  it("refuses a write command outside the provider's trustedDirs without running it", async () => {
    const fixture = writeCommandFixture(ok);
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-manual-exec-trusted-"));
    roots.push(elsewhere);
    await expect(
      write(manualConfig({ trustedDirs: [elsewhere], write: { command: fixture.commandPath } })),
    ).rejects.toThrow(/write command is outside trustedDirs/u);
    expect(fixture.ran()).toBe(false);
  });

  it("refuses a symlinked write command without running it", async () => {
    const fixture = writeCommandFixture(ok);
    const link = path.join(fixture.rootDir, "write-link");
    fs.symlinkSync(fixture.commandPath, link);
    await expect(write(manualConfig({ write: { command: link } }))).rejects.toThrow(
      /write command must not be a symlink/u,
    );
    expect(fixture.ran()).toBe(false);
  });

  it("refuses to write during update rehearsal without running the command", async () => {
    const fixture = writeCommandFixture(ok);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-manual-exec-rehearsal-"));
    roots.push(root);
    const env: NodeJS.ProcessEnv = {
      ...buildUpdateRehearsalPathEnv(root),
      ...buildUpdateDoctorEnv({
        allowGatewayServiceRepair: false,
        allowGatewayActivation: false,
        serviceRepairPolicy: "external",
      }),
    };
    await expect(
      write(manualConfig({ write: { command: fixture.commandPath } }), env),
    ).rejects.toThrow(/update rehearsal/u);
    expect(fixture.ran()).toBe(false);
  });

  it("still refuses a manual exec provider that declares no write command, naming the key", async () => {
    await expect(write(manualConfig({}))).rejects.toThrow(/secrets\.providers\.vault\.write/u);
  });

  it("flags an insecure write command in config validation", async () => {
    const fixture = writeCommandFixture(ok);
    fs.chmodSync(fixture.commandPath, 0o777);
    const issues = await collectConfigSecretProviderErrors({
      config: manualConfig({ command: process.execPath, write: { command: fixture.commandPath } }),
    });
    expect(issues.map((issue) => issue.path)).toContain("secrets.providers.vault.write.command");
  });
});

describe("manual exec provider write schema", () => {
  it("accepts a write command beside the read command", () => {
    expect(
      validateConfigObjectRaw(
        manualConfig({
          write: {
            command: "/usr/local/bin/vault-writer",
            args: ["--write"],
            timeoutMs: 10_000,
            noOutputTimeoutMs: 5_000,
          },
        }),
      ).ok,
    ).toBe(true);
  });

  it.each([
    ["a relative write command", { command: "vault-writer" }],
    ["an unknown write key", { command: "/usr/local/bin/vault-writer", shell: true }],
  ])("rejects %s", (_name, writeConfig) => {
    expect(validateConfigObjectRaw(manualConfig({ write: writeConfig })).ok).toBe(false);
  });
});
