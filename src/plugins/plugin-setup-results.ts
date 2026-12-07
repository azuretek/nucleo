// Plugin setup entries answer two questions from the config, the environment and their own code:
// which config migrations apply, and which plugins a config enables. Loading a setup entry captures
// its whole package, which costs seconds per installed plugin on every start. A pass records the
// inputs it read and its answer, so a later start with the same inputs reuses the answer instead of
// loading every setup entry again.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/state-dir.js";
import {
  resolveRuntimeServiceBuildId,
  resolveRuntimeServiceCommit,
  resolveRuntimeServiceVersion,
} from "../version.js";

/** One file per state directory, holding the inputs and answers of recent passes. */
export const PLUGIN_SETUP_RESULTS_FILE = "plugin-setup-results.json";
/** Set to "0" to load every setup entry on every pass, as before. */
export const PLUGIN_SETUP_RESULTS_ENV = "OPENCLAW_PLUGIN_SETUP_RESULTS";

const STORE_VERSION = 1;
const MAX_RECORDED = 4;
const MAX_PLUGIN_FILES = 20_000;

export type PluginSetupResultKind = "config-migrations" | "auto-enable";

type StoredResult = { fingerprint: string; value: unknown; recordedAt: number };
type StoredResults = {
  version: 1;
  results: Partial<Record<PluginSetupResultKind, StoredResult[]>>;
};

/** What a plugin's setup answers depend on, beyond the config and the environment. */
export type PluginSetupInput = {
  id: string;
  origin: string;
  rootDir: string;
  /** Files the setup entry reads that may live outside the plugin root, such as its manifest. */
  files: readonly string[];
};

/** Off when switched off, and under the test runner unless a test asks for it. */
export function isPluginSetupResultReuseEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[PLUGIN_SETUP_RESULTS_ENV] === "0") {
    return false;
  }
  return !env.VITEST || env[PLUGIN_SETUP_RESULTS_ENV] === "1";
}

function storePath(env: NodeJS.ProcessEnv): string {
  return path.join(resolveStateDir(env), PLUGIN_SETUP_RESULTS_FILE);
}

function statIdentity(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/**
 * Every file and directory under the plugin root except its dependencies, by stat identity.
 * Any write changes ctime, so an edited, added, removed or replaced file changes the list.
 */
function pluginTreeIdentity(rootDir: string): string[] | undefined {
  const entries: string[] = [];
  const visit = (directory: string): boolean => {
    let names: string[];
    try {
      names = fs.readdirSync(directory).toSorted();
    } catch {
      return false;
    }
    for (const name of names) {
      if (name === "node_modules" || name === ".git") {
        continue;
      }
      const file = path.join(directory, name);
      let stat: fs.BigIntStats;
      try {
        stat = fs.lstatSync(file, { bigint: true });
      } catch {
        return false;
      }
      entries.push(`${path.relative(rootDir, file)}\0${statIdentity(stat)}`);
      if (entries.length > MAX_PLUGIN_FILES) {
        return false;
      }
      if (stat.isDirectory() && !visit(file)) {
        return false;
      }
    }
    return true;
  };
  try {
    entries.push(`.\0${statIdentity(fs.statSync(rootDir, { bigint: true }))}`);
  } catch {
    return undefined;
  }
  return visit(rootDir) ? entries : undefined;
}

// Container activation hands each boot its own socket and progress file paths. They steer the
// activation listener, never a plugin, and would otherwise make every boot look new.
const ACTIVATION_PLUMBING_ENV = /^OPENCLAW_(ACTIVATION_[A-Z_]+|DOCTOR_ACTIVATION)$/u;

function hashEnv(env: NodeJS.ProcessEnv): string {
  const hash = createHash("sha256");
  for (const key of Object.keys(env)
    .filter((name) => !ACTIVATION_PLUMBING_ENV.test(name))
    .toSorted()) {
    hash
      .update(key)
      .update("\0")
      .update(env[key] ?? "")
      .update("\0");
  }
  return hash.digest("hex");
}

/**
 * The inputs of one pass, or undefined when they cannot be pinned: a plugin loaded from a
 * workspace or a configured load path is edited in place, and an unreadable plugin root gives
 * nothing to compare. The environment is hashed whole, so no secret is ever stored.
 */
export function resolvePluginSetupInputsFingerprint(params: {
  kind: PluginSetupResultKind;
  config: unknown;
  env: NodeJS.ProcessEnv;
  plugins: readonly PluginSetupInput[];
  scope?: unknown;
}): string | undefined {
  const plugins: unknown[] = [];
  for (const plugin of params.plugins.toSorted((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  )) {
    if (plugin.origin !== "bundled" && plugin.origin !== "global") {
      return undefined;
    }
    const tree = pluginTreeIdentity(plugin.rootDir);
    if (!tree) {
      return undefined;
    }
    const files: string[] = [];
    for (const file of plugin.files) {
      try {
        files.push(`${file}\0${statIdentity(fs.statSync(file, { bigint: true }))}`);
      } catch {
        return undefined;
      }
    }
    plugins.push({ id: plugin.id, origin: plugin.origin, rootDir: plugin.rootDir, tree, files });
  }
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: STORE_VERSION,
        kind: params.kind,
        runtime: [
          resolveRuntimeServiceVersion(params.env),
          resolveRuntimeServiceBuildId(),
          resolveRuntimeServiceCommit(),
        ],
        cwd: process.cwd(),
        env: hashEnv(params.env),
        scope: params.scope ?? null,
        config: params.config ?? null,
        plugins,
      }),
    )
    .digest("hex");
}

function readStore(env: NodeJS.ProcessEnv): StoredResults {
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath(env), "utf8")) as Partial<StoredResults>;
    if (parsed.version === STORE_VERSION && parsed.results && typeof parsed.results === "object") {
      return { version: STORE_VERSION, results: parsed.results };
    }
  } catch {
    // Missing or unreadable: the pass loads every setup entry, which is always correct.
  }
  return { version: STORE_VERSION, results: {} };
}

/** The answer a pass over exactly these inputs recorded, if any. */
export function readPluginSetupResult(
  kind: PluginSetupResultKind,
  fingerprint: string,
  env: NodeJS.ProcessEnv,
): { value: unknown } | undefined {
  const entries = readStore(env).results[kind];
  const entry = Array.isArray(entries)
    ? entries.find((candidate) => candidate?.fingerprint === fingerprint)
    : undefined;
  return entry ? { value: entry.value } : undefined;
}

/** Records the answer of a pass that loaded every relevant setup entry. */
export function recordPluginSetupResult(
  kind: PluginSetupResultKind,
  fingerprint: string,
  value: unknown,
  env: NodeJS.ProcessEnv,
  now: () => number = Date.now,
): void {
  const store = readStore(env);
  const previous = Array.isArray(store.results[kind]) ? store.results[kind] : [];
  store.results[kind] = [
    { fingerprint, value, recordedAt: now() },
    ...previous.filter((entry) => entry?.fingerprint !== fingerprint),
  ].slice(0, MAX_RECORDED);
  const file = storePath(env);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch {
    // Unrecorded means the next pass loads every setup entry again; never a correctness problem.
  }
}
