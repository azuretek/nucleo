#!/usr/bin/env node
// Splits the lint and tests gate steps into parts that run as parallel CI jobs.
//
// ★ One owner for the split. The manifest's `lintParts` and `testParts` list the parts, this module
// says what each part runs, and the workflow builds its job matrices from `--matrix` here, so the
// jobs and the partition can never disagree. A list that leaves any work out, or runs any twice, is
// refused. No part at all runs the whole step in one process, as the assembly host's gate does.
//
// A part is a comma list of selectors.
//
// tests:
//   node          our own Node tests (distro/*.test.mjs), one run per patch
//   vitest[:k/n]  every bare-Vitest file, or the k-th of n slices
//   repo[:k/n]    every repository-runner file that is not E2E, or the k-th of n slices
//   e2e           every repository-runner E2E file, after the E2E runtime is prepared once
//
// lint, the split upstream's own CI uses on hosted runners:
//   core[:k/n]        upstream's core oxlint Programs, or the k-th of n stripes
//   extensions[:k/n]  upstream's plugin oxlint Programs, or the k-th of n stripes
//   rest              upstream's lint without those: the Control UI i18n check, the scripts
//                     oxlint Program and stylelint
//   types[:k/n]       upstream's test type-check, only the test graphs the change can affect, or
//                     the k-th of n slices of those; planTestTypes below says which graphs,
//                     sliceTestTypes which slice checks each, and test-types.mjs runs them
//
// With no part set, as on the assembly host, the lint step runs upstream's lint and then the same
// scoped test type-check, each in one process.
//
// Usage: node scripts/gate-parts.mjs --matrix <lint|tests>   print the parts as JSON, or exit 1
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const KINDS = {
  tests: { sliced: ["vitest", "repo"], whole: ["node", "e2e"] },
  lint: { sliced: ["core", "extensions", "types"], whole: ["rest"] },
};

// ★ Bounded per command. A type-check command that hangs would otherwise hold its job until the
// workflow's own job limit, with no line saying which command it was. Every test graph at once,
// which a change to the compiler configuration or to this tooling selects, took 14 minutes on a
// 16-core work host with a cold compiler cache, about 6 of them the typed runtime dist its
// agents-root graph builds first; the bound leaves room for a slower hosted runner.
export const TYPES_MS = 30 * 60 * 1000;

// Graphs one upstream runner checks at a time: the overlap upstream's hosted test-types jobs ask
// for. Upstream checks its root partitions one at a time whatever is asked, to bound their heap.
export const TYPES_CONCURRENCY = 2;

// The script that plans and runs the types parts, beside this module, so a gate runs its own copy.
export const TEST_TYPES_SCRIPT = fileURLToPath(new URL("./test-types.mjs", import.meta.url));

// Returns one key per selector of the step: a whole kind is true or false, a sliced kind is null
// (not in this part) or { k, n }.
export function parsePart(step, text) {
  const kinds = KINDS[step];
  if (!kinds) {
    throw new Error("no parts for gate step " + JSON.stringify(step));
  }
  const part = {};
  for (const kind of kinds.whole) {
    part[kind] = false;
  }
  for (const kind of kinds.sliced) {
    part[kind] = null;
  }
  for (const raw of String(text).split(",")) {
    const selector = raw.trim();
    const m = /^([a-z0-9]+)(?::(\d+)\/(\d+))?$/.exec(selector);
    const kind = m && m[1];
    if (!m || !(kinds.whole.includes(kind) || kinds.sliced.includes(kind))) {
      throw new Error("unknown " + step + " part selector: " + JSON.stringify(selector));
    }
    if (part[kind]) {
      throw new Error("selector repeated in one part: " + selector);
    }
    if (kinds.whole.includes(kind)) {
      if (m[2]) {
        throw new Error(kind + " is not sliced: " + selector);
      }
      part[kind] = true;
      continue;
    }
    const slice = m[2] ? { k: Number(m[2]), n: Number(m[3]) } : { k: 1, n: 1 };
    if (!(slice.n >= 1 && slice.k >= 1 && slice.k <= slice.n)) {
      throw new Error("slice out of range: " + selector);
    }
    part[kind] = slice;
  }
  return part;
}

// The k-th of n slices of a file list, each file once, in manifest order, dealt round-robin: every
// file lands in exactly one slice and the slices stay even in count.
export function sliceFiles(files, slice) {
  const unique = [...new Set(files)];
  if (!slice || slice.n === 1) {
    return unique;
  }
  return unique.filter((_, i) => i % slice.n === slice.k - 1);
}

// Every whole selector exactly once, and every sliced kind split into one complete set of slices.
export function checkParts(step, parts) {
  const kinds = KINDS[step];
  if (!kinds) {
    return ["no parts for gate step " + JSON.stringify(step)];
  }
  if (!Array.isArray(parts) || !parts.length) {
    return [step + " parts must be a non-empty list"];
  }
  const errors = [];
  const parsed = [];
  for (const text of parts) {
    try {
      parsed.push(parsePart(step, text));
    } catch (error) {
      errors.push(error.message);
    }
  }
  if (errors.length) {
    return errors;
  }
  for (const kind of kinds.whole) {
    const count = parsed.filter((p) => p[kind]).length;
    if (count !== 1) {
      errors.push(kind + " must be in exactly one part, found " + count);
    }
  }
  for (const kind of kinds.sliced) {
    const slices = parsed.map((p) => p[kind]).filter(Boolean);
    const sizes = new Set(slices.map((s) => s.n));
    if (sizes.size !== 1) {
      const found = sizes.size ? [...sizes].join(" and ") : "none";
      errors.push(kind + " must be split one way, found " + found);
      continue;
    }
    const [n] = sizes;
    const ks = slices.map((s) => s.k).sort((a, b) => a - b);
    const want = Array.from({ length: n }, (_, i) => i + 1);
    if (ks.join(",") !== want.join(",")) {
      errors.push(kind + " slices must be 1.." + n + " once each, found " + ks.join(","));
    }
  }
  return errors;
}

// The commands one lint part runs, in order, as [bin, args] or [bin, args, { timeoutMs }]. Upstream's
// own shard runners do the striping, with the flags upstream's CI passes on hosted runners.
export function lintCommands(text) {
  const part = parsePart("lint", text);
  const shards = ["--import", "tsx", "scripts/run-oxlint-shards.mts"];
  const commands = [];
  if (part.core) {
    commands.push([
      "node",
      [
        ...shards,
        "--only=core",
        "--split-core",
        "--core-stripe=" + part.core.k + "/" + part.core.n,
        "--threads=1",
      ],
    ]);
  }
  if (part.extensions) {
    commands.push([
      "node",
      [
        ...shards,
        "--only=extensions",
        "--extension-stripe=" + part.extensions.k + "/" + part.extensions.n,
        "--threads=1",
      ],
    ]);
  }
  if (part.rest) {
    commands.push(["pnpm", ["run", "lint", "--only=scripts", "--threads=1"]]);
  }
  if (part.types) {
    commands.push(testTypesCommand(TYPES_MS, part.types));
  }
  return commands;
}

// Under tsx, because the plan reads upstream's graph registry and file listing, which are TypeScript.
function testTypesCommand(timeoutMs, slice) {
  const sliced = slice && slice.n > 1 ? ["--slice", slice.k + "/" + slice.n] : [];
  return ["node", ["--import", "tsx", TEST_TYPES_SCRIPT, ...sliced], { timeoutMs }];
}

// The commands the lint step runs with no part set: upstream's lint, then the scoped test
// type-check, with room for a slower host than CI's.
export function wholeLintCommands() {
  return [["pnpm", ["run", "lint"]], testTypesCommand(4 * TYPES_MS)];
}

// ★ Which test graphs a change can affect. The owner's rule: the gate tests only what a change
// touches. A graph is affected when a changed file is one of its compiler inputs, which upstream's
// own file listing (tsgo --listFilesOnly) names with every file it imports, transitively. Never
// under-select: a change whose reach the listing cannot show selects every graph.
//
// Upstream's changed-path planner (createChangedCiTypeCheckPlan) does the same over the same
// listing, but sends any path that is not TypeScript source to every graph, so a docs-only or
// distro-only change would check all 34; this keeps its admission rules and adds the paths it
// cannot place: documentation and fork-owned files reach no graph, a data file reaches the graphs
// that list it.

// Compiler configuration, dependencies and ambient declarations: they change every graph's
// resolution or global types without being an import of any one file.
const COMPILER_CONFIG =
  /(?:^|\/)(?:tsconfig[^/]*\.json|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc)$|\.d\.[cm]?ts$|^patches\//u;

// Runtime source the typed runtime dist is built from, and the build scripts. A graph whose test
// imports that dist reads its declarations, which no file listing traces back to their source. A
// test file is never in the runtime build.
const DIST_SOURCE = /^(?:src|packages|scripts)\//u;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

// Fork-owned files that decide which graphs run or how: the gate, this plan and the workflow.
export const FORK_TYPE_TOOLING = [
  ".github/workflows/distro.yml",
  "distro/nucleo.json",
  "distro/scripts/gate-parts.mjs",
  "distro/scripts/nucleo.mjs",
  "distro/scripts/test-types.mjs",
];

// Upstream's type-check runner and graph registry; every file they load is tooling too.
export const UPSTREAM_TYPE_TOOLING_ENTRIES = [
  "scripts/run-tsgo-core-test-shards.mjs",
  "scripts/check-tsgo-core-boundary.mts",
  "scripts/run-tsgo.mjs",
];

// Every file the entries load, following each relative module path they name. A path written as a
// string, as tsx shims name their implementation, counts too: this may take in more than runs,
// never less. read(file) returns the file's text, or null when it does not exist.
export function importClosure(entries, read) {
  const seen = new Set();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) {
      continue;
    }
    const text = read(file);
    if (text === null || text === undefined) {
      continue;
    }
    seen.add(file);
    for (const m of text.matchAll(/["'`](\.{1,2}\/[^"'`\s]+?\.[cm]?[jt]sx?)["'`]/gu)) {
      queue.push(posix.normalize(posix.join(posix.dirname(file), m[1])));
    }
  }
  return seen;
}

// Sorts each changed path into one of three: reaches no graph (neutral), may reach any graph (all),
// or reaches the graphs whose file listing names it (members).
export function classifyTestTypePaths(paths, { forkOwnedPaths = [], tooling = new Set(), exists }) {
  const out = { neutral: [], all: [], members: [] };
  for (const file of new Set(paths)) {
    const forkOwned = forkOwnedPaths.some(
      (owned) => file === owned || file.startsWith(owned + "/"),
    );
    if (tooling.has(file)) {
      out.all.push({ file, why: "type-check tooling" });
    } else if (/\.mdx?$/u.test(file)) {
      out.neutral.push({ file, why: "documentation" });
    } else if (/^ui\/.+\.css$/u.test(file)) {
      out.neutral.push({ file, why: "Control UI style" });
    } else if (forkOwned) {
      out.neutral.push({ file, why: "fork-owned, in no upstream graph" });
    } else if (!exists(file)) {
      out.all.push({ file, why: "deleted or renamed, so a file that imported it may break" });
    } else if (COMPILER_CONFIG.test(file)) {
      out.all.push({ file, why: "compiler configuration, dependencies or declarations" });
    } else if (!file.includes("/")) {
      out.all.push({ file, why: "a root file, which may configure the compiler or the build" });
    } else {
      out.members.push(file);
    }
  }
  return out;
}

// The plan for one change. testGraphs lists every test graph name in upstream's order;
// distDependent names the graphs whose test imports the typed runtime dist; inventory() returns
// [{ name, files }] for every test graph and is called only when a path needs it.
export async function planTestTypes({
  paths,
  forkOwnedPaths = [],
  tooling = new Set(),
  exists,
  testGraphs,
  distDependent = [],
  inventory,
}) {
  const classified = classifyTestTypePaths(paths, { forkOwnedPaths, tooling, exists });
  const plan = (mode, graphs, extra = {}) => ({ mode, graphs, classified, ...extra });
  if (classified.all.length) {
    return plan("all", [...testGraphs]);
  }
  if (!classified.members.length) {
    return plan("none", []);
  }
  let listed;
  try {
    listed = await inventory();
  } catch (error) {
    return plan("all", [...testGraphs], { why: "the file listing failed: " + error.message });
  }
  const files = new Map(listed.map((graph) => [graph.name, new Set(graph.files)]));
  const missing = testGraphs.filter((name) => !files.has(name));
  if (missing.length) {
    return plan("all", [...testGraphs], { why: "no file listing for " + missing.join(", ") });
  }
  // Fork-owned files are neutral only while no graph lists one; a patch that made upstream code
  // import one would otherwise hide every later change to it.
  for (const [name, set] of files) {
    for (const file of set) {
      if (forkOwnedPaths.some((owned) => file === owned || file.startsWith(owned + "/"))) {
        return plan("all", [...testGraphs], { why: name + " lists the fork-owned " + file });
      }
    }
  }
  const reasons = new Map();
  const unowned = [];
  const add = (name, file) => {
    if (!reasons.has(name)) {
      reasons.set(name, []);
    }
    reasons.get(name).push(file);
  };
  for (const file of classified.members) {
    const owners = testGraphs.filter((name) => files.get(name).has(file));
    if (DIST_SOURCE.test(file) && !TEST_FILE.test(file)) {
      owners.push(...distDependent);
    }
    for (const name of new Set(owners)) {
      add(name, file);
    }
    if (!owners.length) {
      unowned.push(file);
    }
  }
  const graphs = testGraphs.filter((name) => reasons.has(name));
  return plan(graphs.length ? "changed" : "none", graphs, { reasons, unowned });
}

// ★ Which types slice checks each selected graph. The owner's rule: the types check never becomes
// the gate's slowest job. Every slice plans the same selection and checks only its own share, so
// the slices are one deterministic split of the selection, each graph in exactly one.
//
// The graphs whose test imports the typed runtime dist (distDependent, agents-root) take slice 1
// alone whenever the change reaches them, because upstream's runner builds that dist, about 380 s
// on the work host, before it checks any graph of the batch that holds one. Every other selected
// graph goes, costliest first, to the least loaded of the remaining slices, or of all n when no
// dist graph is selected, ties going to the lower slice and to upstream's order. A graph costs its
// TYPES_GRAPH_SECONDS, divided by TYPES_CONCURRENCY unless upstream checks it one at a time
// (serial: the root partitions). A slice that gets no graph checks nothing and says so.

// Seconds each graph took in upstream's runner, cold compiler cache, 16-core work host, with every
// graph selected. A graph missing here, as after a re-pin adds one, costs TYPES_GRAPH_DEFAULT.
export const TYPES_GRAPH_SECONDS = {
  "core-test-agents-root": 21,
  "core-test-agents-other": 21,
  "core-test-agents-tools": 21,
  "core-test-gateway-root": 27,
  "core-test-gateway-server": 26,
  "core-test-gateway-other": 26,
  "core-test-infra": 21,
  "core-test-state-logging": 21,
  "core-test-commands": 21,
  "core-test-plugins-platform": 21,
  "core-test-config-cli": 25,
  "core-test-messaging": 20,
  "core-test-services": 20,
  "core-test-other": 21,
  "core-test-ui-pages": 25,
  "core-test-ui-e2e": 25,
  "core-test-ui-other": 28,
  "core-test-packages": 22,
  "core-test-plugin-sdk": 27,
  "core-test-commands-doctor": 28,
  "core-test-cli-update": 23,
  "core-test-gateway-methods": 31,
  "core-test-ui-chat": 33,
  "core-test-agents-sessions": 35,
  "core-test-services-cron": 25,
  "core-test-ui-app": 24,
  "core-test-ui-components": 25,
  "core-test-templates": 19,
  "core-test-ui-e2e-chat": 25,
  "extensions-test": 40,
  "test-root-tooling": 27,
  "test-root-scripts": 28,
  "test-root-e2e": 25,
  "test-root-other": 30,
};
export const TYPES_GRAPH_DEFAULT = 30;

// All n slices of the selected graphs, each in upstream's order. graphs is the selection in
// upstream's order; distDependent and serial name graphs as above; seconds overrides the table.
export function sliceTestTypes(
  graphs,
  n,
  { distDependent = [], serial = [], seconds = TYPES_GRAPH_SECONDS } = {},
) {
  if (!(Number.isInteger(n) && n >= 1)) {
    throw new Error("types slices out of range: " + n);
  }
  const selected = [...new Set(graphs)];
  const order = new Map(selected.map((name, i) => [name, i]));
  const slices = Array.from({ length: n }, () => []);
  const dist = n > 1 ? selected.filter((name) => distDependent.includes(name)) : [];
  slices[0].push(...dist);
  const open = dist.length ? slices.slice(1) : slices;
  const loads = open.map(() => 0);
  const cost = (name) =>
    (Object.hasOwn(seconds, name) ? seconds[name] : TYPES_GRAPH_DEFAULT) /
    (serial.includes(name) ? 1 : TYPES_CONCURRENCY);
  const rest = selected
    .filter((name) => !dist.includes(name))
    .toSorted((a, b) => cost(b) - cost(a) || order.get(a) - order.get(b));
  for (const name of rest) {
    let best = 0;
    for (let i = 1; i < open.length; i++) {
      if (loads[i] < loads[best]) {
        best = i;
      }
    }
    open[best].push(name);
    loads[best] += cost(name);
  }
  return slices.map((slice) => slice.toSorted((a, b) => order.get(a) - order.get(b)));
}

const MANIFEST_KEY = { lint: "lintParts", tests: "testParts" };

function main() {
  const [flag, step] = process.argv.slice(2);
  if (flag !== "--matrix" || !MANIFEST_KEY[step]) {
    console.error("usage: node scripts/gate-parts.mjs --matrix <lint|tests>");
    process.exit(2);
  }
  const here = fileURLToPath(new URL(".", import.meta.url));
  const manifestPath = process.env.NUCLEO_MANIFEST || join(here, "..", "nucleo.json");
  if (!existsSync(manifestPath)) {
    console.error("no manifest at " + manifestPath);
    process.exit(2);
  }
  const parts = JSON.parse(readFileSync(manifestPath, "utf8"))[MANIFEST_KEY[step]];
  const errors = checkParts(step, parts);
  if (errors.length) {
    console.error(
      MANIFEST_KEY[step] +
        " in " +
        manifestPath +
        " is not a complete split:\n  " +
        errors.join("\n  "),
    );
    process.exit(1);
  }
  console.log(JSON.stringify(parts));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
