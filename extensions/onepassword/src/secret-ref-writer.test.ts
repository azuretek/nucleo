import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolvePreferredOpenClawTmpDir,
  tempWorkspaceSync,
  type TempWorkspaceSync,
} from "openclaw/plugin-sdk/temp-path";
import { build } from "tsdown";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createStateSchemaInlinePlugin } from "../../../scripts/lib/state-schema-inline-plugin.mjs";
import { createTrustedNodeFixture } from "./trusted-node.test-support.js";

const sourceResolverPath = fileURLToPath(
  new URL("../onepassword-secret-ref-resolver.js", import.meta.url),
);
const manifestPath = fileURLToPath(new URL("../openclaw.plugin.json", import.meta.url));
const serviceToken = "not-a-real-service-account-token";
const value = "synthetic-1password-written-value";
let stagedRoot: string;
let resolverPath: string;
let trustedNodeRoot: string;
let trustedNodePath: string;
let workspace: TempWorkspaceSync;
let stateWorkspace: TempWorkspaceSync;

beforeAll(async () => {
  const tempRoot = path.join(process.cwd(), ".tmp");
  fs.mkdirSync(tempRoot, { recursive: true });
  stagedRoot = fs.mkdtempSync(path.join(tempRoot, "onepassword-writer-"));
  for (const name of [
    "onepassword-secret-ref-resolver.js",
    "onepassword-op-path.js",
    "onepassword-secret-id.js",
  ]) {
    fs.copyFileSync(
      fileURLToPath(new URL(`../${name}`, import.meta.url)),
      path.join(stagedRoot, name),
    );
  }
  const compiledRoot = path.join(stagedRoot, "compiled");
  await build({
    config: false,
    entry: [path.join(stagedRoot, path.basename(sourceResolverPath))],
    outDir: compiledRoot,
    tsconfig: path.resolve("tsconfig.json"),
    format: "esm",
    outExtensions: () => ({ js: ".js" }),
    dts: false,
    deps: { alwaysBundle: [/^openclaw\//, /^@openclaw\/(?!fs-safe(?:\/|$))/] },
    plugins: [createStateSchemaInlinePlugin()],
  });
  resolverPath = path.join(compiledRoot, path.basename(sourceResolverPath));
  trustedNodeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-1password-node-"));
  trustedNodePath = createTrustedNodeFixture(trustedNodeRoot);
});

afterAll(() => {
  fs.rmSync(stagedRoot, { recursive: true, force: true });
  fs.rmSync(trustedNodeRoot, { recursive: true, force: true });
});

beforeEach(() => {
  const options = {
    rootDir: resolvePreferredOpenClawTmpDir(),
    prefix: "openclaw-1password-write-",
  };
  workspace = tempWorkspaceSync(options);
  stateWorkspace = tempWorkspaceSync(options);
  const tokenDir = path.join(stateWorkspace.dir, "credentials", "onepassword");
  fs.mkdirSync(tokenDir, { recursive: true });
  fs.writeFileSync(path.join(tokenDir, "service-account-token"), serviceToken, { mode: 0o600 });
});

afterEach(() => {
  workspace.cleanup();
  stateWorkspace.cleanup();
});

type Call = { args: string[]; input: string };
type Item = Record<string, unknown> & { id: string; title: string };

function fakeOp(items: Item[], options: { failWrites?: boolean } = {}) {
  const itemsPath = path.join(workspace.dir, "items.json");
  const callsPath = path.join(workspace.dir, "calls.jsonl");
  fs.writeFileSync(itemsPath, JSON.stringify(items));
  const opPath = path.join(workspace.dir, "op");
  fs.writeFileSync(
    opPath,
    `#!${trustedNodePath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const items = JSON.parse(fs.readFileSync(${JSON.stringify(itemsPath)}, "utf8"));
const record = (input) => fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ args, input }) + "\\n");
const save = () => fs.writeFileSync(${JSON.stringify(itemsPath)}, JSON.stringify(items));
if (args[0] === "item" && args[1] === "list") {
  record("");
  process.stdout.write(JSON.stringify(items.map(({ id, title }) => ({ id, title }))));
} else if (args[0] === "item" && args[1] === "get") {
  record("");
  const item = items.find((candidate) => candidate.id === args[2]);
  if (item) process.stdout.write(JSON.stringify(item));
  else { process.stderr.write("no such item"); process.exitCode = 1; }
} else if (args[0] === "item" && (args[1] === "create" || args[1] === "edit")) {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (input += chunk));
  process.stdin.on("end", () => {
    record(input);
    if (${options.failWrites ? "true" : "false"}) {
      process.stderr.write("rejected " + input + " " + process.env.OP_SERVICE_ACCOUNT_TOKEN);
      process.exitCode = 1;
      return;
    }
    const item = JSON.parse(input);
    if (args[1] === "create") items.push({ id: "created-item-id", ...item });
    else items[items.findIndex((candidate) => candidate.id === args[2])] = item;
    save();
    process.stdout.write(JSON.stringify({ id: args[2] ?? "created-item-id" }));
  });
} else {
  record("");
  process.exitCode = 2;
}
`,
    { mode: 0o755 },
  );
  return {
    opPath,
    calls: (): Call[] =>
      fs.existsSync(callsPath)
        ? fs
            .readFileSync(callsPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Call)
        : [],
    items: (): Item[] => JSON.parse(fs.readFileSync(itemsPath, "utf8")) as Item[],
  };
}

function write(opPath: string, id: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [resolverPath, "--write"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        OP_SERVICE_ACCOUNT_TOKEN: "",
        CLAW_1PASSWORD_OP: opPath,
        OPENCLAW_STATE_DIR: stateWorkspace.dir,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify({ protocolVersion: 1, provider: "onepassword", id, value }));
  });
}

function expectValueOnlyOnStdin(calls: Call[]) {
  for (const call of calls) {
    expect(call.args.join(" ")).not.toContain(value);
    expect(call.args.join(" ")).not.toContain(serviceToken);
  }
}

describe("1Password SecretRef writer", () => {
  it("declares its write command in the plugin manifest", () => {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      secretProviderIntegrations?: Record<string, { write?: { args?: string[] } }>;
    };
    expect(manifest.secretProviderIntegrations?.onepassword?.write?.args).toEqual([
      "./onepassword-secret-ref-resolver.js",
      "--write",
    ]);
  });

  it("creates a missing item with the value in a concealed field", async () => {
    const op = fakeOp([]);
    const result = await write(op.opPath, "op://Automation/Cuate token/credential");
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toEqual({ protocolVersion: 1, ok: true });
    const calls = op.calls();
    expect(calls.map((call) => call.args)).toEqual([
      ["item", "list", "--vault", "Automation", "--format", "json"],
      ["item", "create", "-", "--vault", "Automation", "--format", "json"],
    ]);
    expectValueOnlyOnStdin(calls);
    expect(op.items()).toEqual([
      expect.objectContaining({
        title: "Cuate token",
        category: "API_CREDENTIAL",
        fields: [expect.objectContaining({ label: "credential", type: "CONCEALED", value })],
      }),
    ]);
  });

  it("updates the field of an existing item and keeps its other fields", async () => {
    const op = fakeOp([
      {
        id: "existing-item-id",
        title: "Cuate token",
        category: "API_CREDENTIAL",
        fields: [
          { id: "credential", label: "credential", type: "CONCEALED", value: "old-value" },
          { id: "notesPlain", label: "notesPlain", type: "STRING", value: "kept" },
        ],
      },
    ]);
    const result = await write(op.opPath, "Automation/Cuate token/credential");
    expect(JSON.parse(result.stdout)).toEqual({ protocolVersion: 1, ok: true });
    const calls = op.calls();
    expect(calls.map((call) => call.args)).toEqual([
      ["item", "list", "--vault", "Automation", "--format", "json"],
      ["item", "get", "existing-item-id", "--vault", "Automation", "--format", "json"],
      ["item", "edit", "existing-item-id", "--vault", "Automation", "--format", "json"],
    ]);
    expectValueOnlyOnStdin(calls);
    expect(op.items()[0]?.fields).toEqual([
      { id: "credential", label: "credential", type: "CONCEALED", value },
      { id: "notesPlain", label: "notesPlain", type: "STRING", value: "kept" },
    ]);
  });

  it("adds a concealed field in the named section when the item lacks it", async () => {
    const op = fakeOp([{ id: "existing-item-id", title: "Cuate", fields: [] }]);
    const result = await write(op.opPath, "Automation/Cuate/hook/secret");
    expect(JSON.parse(result.stdout)).toEqual({ protocolVersion: 1, ok: true });
    expect(op.items()[0]).toMatchObject({
      sections: [{ id: "hook", label: "hook" }],
      fields: [
        {
          id: "secret",
          label: "secret",
          type: "CONCEALED",
          value,
          section: { id: "hook", label: "hook" },
        },
      ],
    });
  });

  it("refuses an item title that names more than one item", async () => {
    const op = fakeOp([
      { id: "first", title: "Cuate" },
      { id: "second", title: "Cuate" },
    ]);
    const result = await write(op.opPath, "Automation/Cuate/credential");
    const response = JSON.parse(result.stdout) as { ok: boolean; error?: { message: string } };
    expect(response.ok).toBe(false);
    expect(response.error?.message).toMatch(/more than one item/u);
    expect(op.calls().map((call) => call.args[1])).toEqual(["list"]);
  });

  it("reports a failed op write without the value or the token", async () => {
    const op = fakeOp([], { failWrites: true });
    const result = await write(op.opPath, "Automation/Cuate/credential");
    expect(result.code).toBe(0);
    const response = JSON.parse(result.stdout) as { ok: boolean; error?: { message: string } };
    expect(response.ok).toBe(false);
    expect(response.error?.message).toMatch(/op item create failed/u);
    expect(result.stdout).not.toContain(value);
    expect(result.stdout).not.toContain(serviceToken);
    expect(result.stderr).not.toContain(value);
  });
});
