#!/usr/bin/env node

import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { text as consumeText } from "node:stream/consumers";
import { runTasksWithConcurrency } from "openclaw/plugin-sdk/concurrency-runtime";
import { coerceErrorMessage as errorMessage } from "openclaw/plugin-sdk/error-runtime";
import { runCommandBuffered } from "openclaw/plugin-sdk/process-runtime";
import {
  DEFAULT_SECRET_FILE_MAX_BYTES,
  tryReadSecretFileSync,
} from "openclaw/plugin-sdk/secret-file-runtime";
import { resolveTrustedOnePasswordCli } from "./onepassword-op-path.js";
import { resolveOnePasswordSecretReference } from "./onepassword-secret-id.js";

const OP_READ_CONCURRENCY = 4;
const OP_READ_TIMEOUT_MS = 7_000;
const MAX_SECRET_REFS_PER_REQUEST = 32;
const MAX_SECRET_VALUE_BYTES = 64 * 1024;
const MAX_ERROR_DETAIL_CHARS = 512;

function writeResponse(response) {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

function parseRequestIds(input) {
  const parsed = JSON.parse(input);
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.ids)) {
    throw new Error("invalid exec SecretRef request");
  }
  return parsed.ids.filter((id) => typeof id === "string" && id.length > 0);
}

async function resolveOpCommand() {
  const command = process.env.CLAW_1PASSWORD_OP?.trim();
  if (command && !path.isAbsolute(command)) {
    throw new Error(`CLAW_1PASSWORD_OP must be an absolute path: ${command}`);
  }
  const resolved = await resolveTrustedOnePasswordCli({
    ...(command ? { configuredPath: command } : {}),
    pathEnv: process.env.PATH,
  });
  if (resolved) {
    return resolved;
  }
  throw new Error(
    "1Password CLI was not found. Install the official CLI or set CLAW_1PASSWORD_OP to its absolute path.",
  );
}

function opMissingMessage(command) {
  return `1Password CLI "${command}" is not installed or cannot be executed. Install the official 1Password CLI v2, and set CLAW_1PASSWORD_OP to its absolute path.`;
}

function resolveOsHome() {
  const home =
    process.platform === "win32"
      ? process.env.USERPROFILE?.trim() || process.env.HOME?.trim() || os.homedir()
      : process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || os.homedir();
  if (!home) {
    throw new Error("Unable to resolve the user home for the 1Password CLI.");
  }
  if (process.platform === "win32") {
    if (!path.win32.isAbsolute(home)) {
      throw new Error("The Windows user profile path for the 1Password CLI must be absolute.");
    }
    return path.win32.normalize(home);
  }
  return path.resolve(home);
}

function resolveOpenClawHome() {
  const explicit = process.env.OPENCLAW_HOME?.trim();
  if (!explicit) {
    return resolveOsHome();
  }
  if (explicit === "~" || explicit.startsWith("~/") || explicit.startsWith("~\\")) {
    return path.resolve(explicit.replace(/^~(?=$|[\\/])/u, () => resolveOsHome()));
  }
  return path.resolve(explicit);
}

function resolveStateDir() {
  const override = process.env.OPENCLAW_STATE_DIR?.trim();
  if (override) {
    if (override === "~" || override.startsWith("~/") || override.startsWith("~\\")) {
      return path.resolve(override.replace(/^~(?=$|[\\/])/u, () => resolveOpenClawHome()));
    }
    return path.resolve(override);
  }
  const home = resolveOpenClawHome();
  const profile = process.env.OPENCLAW_PROFILE?.trim();
  if (profile && profile.toLowerCase() !== "default") {
    // Keep the static resolver aligned with the root CLI profile contract without importing core.
    if (!/^[A-Za-z0-9_-]+$/u.test(profile)) {
      throw new Error("invalid OpenClaw profile name");
    }
    return path.join(home, `.openclaw-${profile}`);
  }
  const current = path.join(home, ".openclaw");
  const legacy = path.join(home, ".clawdbot");
  return fsSync.existsSync(current) || !fsSync.existsSync(legacy) ? current : legacy;
}

function readServiceAccountToken() {
  // Keep this child-process path aligned with the broker path in index.ts.
  // The resolver is a static asset and cannot import the plugin runtime.
  const tokenFile = path.join(
    resolveStateDir(),
    "credentials",
    "onepassword",
    "service-account-token",
  );
  try {
    const token = tryReadSecretFileSync(tokenFile, "1Password service account token", {
      maxBytes: DEFAULT_SECRET_FILE_MAX_BYTES,
      rejectHardlinks: false,
      rejectSymlink: true,
    });
    if (!token) {
      throw new Error("missing token file");
    }
    return token;
  } catch {
    throw new Error(
      "1Password service account token file is missing, empty, unsafe, or too large. Configure the onepassword plugin token file first.",
    );
  }
}

function opEnvironment(token) {
  // The managed resolver is non-interactive. Never let a host desktop integration turn a
  // Gateway secret read into an authorization or macOS App Data prompt.
  const home = resolveOsHome();
  const env = {
    HOME: home,
    OP_SERVICE_ACCOUNT_TOKEN: token,
    OP_BIOMETRIC_UNLOCK_ENABLED: "false",
    OP_LOAD_DESKTOP_APP_SETTINGS: "false",
  };
  if (process.platform !== "win32") {
    return env;
  }
  const readWindowsDirectory = (name, fallback) => {
    const value = process.env[name]?.trim() || fallback;
    if (!path.win32.isAbsolute(value)) {
      throw new Error(`The Windows ${name} path for the 1Password CLI must be absolute.`);
    }
    return path.win32.normalize(value);
  };
  const profileRoot = path.win32.parse(home).root;
  const localAppData = readWindowsDirectory(
    "LOCALAPPDATA",
    path.win32.join(home, "AppData", "Local"),
  );
  return {
    ...env,
    USERPROFILE: home,
    HOMEDRIVE: profileRoot.replace(/[\\/]$/u, ""),
    HOMEPATH: home.slice(Math.max(0, profileRoot.length - 1)),
    APPDATA: readWindowsDirectory("APPDATA", path.win32.join(home, "AppData", "Roaming")),
    LOCALAPPDATA: localAppData,
    TEMP: readWindowsDirectory("TEMP", path.win32.join(localAppData, "Temp")),
    TMP: readWindowsDirectory("TMP", path.win32.join(localAppData, "Temp")),
  };
}

async function runOpRead(opCommand, token, secretReference) {
  const result = await runCommandBuffered(
    [opCommand, "read", "--cache=false", "--no-newline", secretReference],
    {
      baseEnv: {},
      env: opEnvironment(token),
      maxOutputBytes: MAX_SECRET_VALUE_BYTES,
      timeoutMs: OP_READ_TIMEOUT_MS,
    },
  );
  if (result.termination === "error" && result.error?.code === "ENOENT") {
    throw new Error(opMissingMessage(opCommand));
  }
  if (result.termination === "timeout") {
    throw new Error(`op read timed out after ${OP_READ_TIMEOUT_MS}ms.`);
  }
  if (result.termination === "output-limit") {
    throw new Error("op read output exceeded the limit.");
  }
  if (result.termination === "error") {
    throw new Error("op read could not be started.");
  }
  if (result.code !== 0) {
    const { redactSensitiveText } = await import("openclaw/plugin-sdk/security-runtime");
    let detail = result.stderr.toString("utf8").replaceAll(token, "***");
    const secret = result.stdout.toString("utf8");
    if (secret) {
      detail = detail.replaceAll(secret, "***");
    }
    // Redact before truncation so a cut cannot hide the prefix identifying a credential.
    detail = redactSensitiveText(detail, { mode: "tools" }).trim().slice(-MAX_ERROR_DETAIL_CHARS);
    throw new Error(
      `op read failed with exit code ${String(result.code)}.${detail ? ` ${detail}` : ""}`,
    );
  }
  return result.stdout.toString("utf8");
}

async function resolveFromOnePassword(ids) {
  const response = { protocolVersion: 1, values: {}, errors: {} };
  if (ids.length > MAX_SECRET_REFS_PER_REQUEST) {
    const message = `1Password SecretRef resolver supports at most ${MAX_SECRET_REFS_PER_REQUEST} references per request.`;
    for (const id of ids) {
      response.errors[id] = { message };
    }
    return response;
  }
  const opCommand = await resolveOpCommand();
  const token = readServiceAccountToken();
  await runTasksWithConcurrency({
    limit: OP_READ_CONCURRENCY,
    throwOnError: true,
    tasks: ids.map((id) => async () => {
      try {
        response.values[id] = await runOpRead(
          opCommand,
          token,
          resolveOnePasswordSecretReference(id),
        );
      } catch (error) {
        response.errors[id] = {
          message: errorMessage(error),
        };
      }
    }),
  });
  return response;
}

const OP_WRITE_TIMEOUT_MS = 20_000;
const MAX_ITEM_JSON_BYTES = 1024 * 1024;

function parseWriteRequest(input) {
  const parsed = JSON.parse(input);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof parsed.id !== "string" ||
    typeof parsed.value !== "string" ||
    parsed.value.length === 0
  ) {
    throw new Error("invalid exec SecretRef write request");
  }
  return { id: parsed.id, value: parsed.value };
}

function parseWriteTarget(id) {
  const native = resolveOnePasswordSecretReference(id).slice("op://".length);
  if (native.includes("?")) {
    throw new Error("A 1Password write reference cannot carry query attributes.");
  }
  const parts = native.split("/");
  return {
    vault: parts[0],
    item: parts[1],
    section: parts.length === 4 ? parts[2] : undefined,
    field: parts[parts.length - 1],
  };
}

function parseOpJson(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    // A parser message quotes its input, and item JSON holds the item's other secrets.
    throw new Error(`${label} returned invalid JSON.`);
  }
}

async function runOpWrite(opCommand, token, args, secrets, input) {
  const label = `op ${args[0]} ${args[1]}`;
  const result = await runCommandBuffered([opCommand, ...args], {
    baseEnv: {},
    env: opEnvironment(token),
    maxOutputBytes: MAX_ITEM_JSON_BYTES,
    timeoutMs: OP_WRITE_TIMEOUT_MS,
    ...(input !== undefined ? { input } : {}),
  });
  if (result.termination === "error" && result.error?.code === "ENOENT") {
    throw new Error(opMissingMessage(opCommand));
  }
  if (result.termination === "timeout") {
    throw new Error(`${label} timed out after ${OP_WRITE_TIMEOUT_MS}ms.`);
  }
  if (result.termination === "output-limit") {
    throw new Error(`${label} output exceeded the limit.`);
  }
  if (result.termination === "error") {
    throw new Error(`${label} could not be started.`);
  }
  if (result.code !== 0) {
    const { redactSensitiveText } = await import("openclaw/plugin-sdk/security-runtime");
    let detail = result.stderr.toString("utf8");
    for (const secret of [token, ...secrets]) {
      if (secret) {
        detail = detail.replaceAll(secret, "(removed)");
      }
    }
    detail = redactSensitiveText(detail, { mode: "tools" }).trim().slice(-MAX_ERROR_DETAIL_CHARS);
    throw new Error(
      `${label} failed with exit code ${String(result.code)}.${detail ? ` ${detail}` : ""}`,
    );
  }
  return result.stdout.toString("utf8");
}

function concealedField(field, section, value) {
  return {
    id: field,
    label: field,
    type: "CONCEALED",
    value,
    ...(section ? { section: { id: section, label: section } } : {}),
  };
}

function namesSection(candidate, section) {
  return candidate?.id === section || candidate?.label === section;
}

async function writeToOnePassword(request) {
  const { vault, item, section, field } = parseWriteTarget(request.id);
  const opCommand = await resolveOpCommand();
  const token = readServiceAccountToken();
  // The value is only ever op's standard input; the escaped form covers op echoing that JSON.
  const secrets = [request.value, JSON.stringify(request.value).slice(1, -1)];
  const run = (args, input) => runOpWrite(opCommand, token, args, secrets, input);
  const listed = parseOpJson(
    await run(["item", "list", "--vault", vault, "--format", "json"]),
    "op item list",
  );
  const matches = Array.isArray(listed)
    ? listed.filter((entry) => entry && (entry.id === item || entry.title === item))
    : [];
  if (matches.length > 1) {
    throw new Error(
      `1Password vault "${vault}" has more than one item named "${item}"; use the item's ID in the reference.`,
    );
  }
  if (matches.length === 0) {
    const template = {
      title: item,
      category: "API_CREDENTIAL",
      ...(section ? { sections: [{ id: section, label: section }] } : {}),
      fields: [concealedField(field, section, request.value)],
    };
    await run(
      ["item", "create", "-", "--vault", vault, "--format", "json"],
      JSON.stringify(template),
    );
    return;
  }
  const itemId = matches[0].id;
  const current = parseOpJson(
    await run(["item", "get", itemId, "--vault", vault, "--format", "json"]),
    "op item get",
  );
  const fields = Array.isArray(current?.fields) ? current.fields : [];
  const existing = fields.filter(
    (candidate) =>
      (candidate?.label === field || candidate?.id === field) &&
      (!section || namesSection(candidate.section, section)),
  );
  if (existing.length > 1) {
    throw new Error(
      `1Password item "${item}" has more than one field named "${field}"; name its section in the reference.`,
    );
  }
  if (existing.length === 1) {
    existing[0].value = request.value;
  } else {
    fields.push(concealedField(field, section, request.value));
    const sections = Array.isArray(current.sections) ? current.sections : [];
    if (section && !sections.some((candidate) => namesSection(candidate, section))) {
      current.sections = [...sections, { id: section, label: section }];
    }
  }
  current.fields = fields;
  await run(
    ["item", "edit", itemId, "--vault", vault, "--format", "json"],
    JSON.stringify(current),
  );
}

async function writeResponseFor(request) {
  try {
    await writeToOnePassword(request);
    return { protocolVersion: 1, ok: true };
  } catch (error) {
    return { protocolVersion: 1, ok: false, error: { message: errorMessage(error) } };
  }
}

async function main() {
  const input = await consumeText(process.stdin.setEncoding("utf8"));
  if (process.argv.includes("--write")) {
    writeResponse(await writeResponseFor(parseWriteRequest(input)));
    return;
  }
  writeResponse(await resolveFromOnePassword(parseRequestIds(input)));
}

main().catch(() => {
  process.stderr.write("1Password SecretRef resolver failed.\n");
  process.exitCode = 1;
});
