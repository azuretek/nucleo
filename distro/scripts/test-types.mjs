#!/usr/bin/env node
// The lint gate's types parts: type-check only the test graphs a change can affect.
//
// ★ The owner's rule: the gate tests only what a change touches, and never upstream's whole suite.
// The change is the diff from where HEAD left the base branch to the working tree: on a pull
// request the base is main, which distro.yml creates from the PR base; on a push to main distro.yml
// names the commit main held before it in NUCLEO_TYPES_BASE; elsewhere it is origin/main. When HEAD
// is the base itself, as on the assembly host, there is no branch to compare, so the change is
// everything the distro carries over the pin. planTestTypes in
// gate-parts.mjs says which graphs that reaches, from upstream's own graph registry and file
// listing, and upstream's own runner checks them. A change that reaches none exits 0 at once and
// says which files it considered. With --slice k/n it checks only the k-th of n slices of that
// selection, which sliceTestTypes in gate-parts.mjs deals; a slice that gets no graph exits 0 and
// says so, so a part the change does not reach adds nothing to the gate.
//
// Run from the checkout root, under tsx: node --import tsx distro/scripts/test-types.mjs
//   --base <ref>    compare against this ref instead of the base branch (also NUCLEO_TYPES_BASE)
//   --diff <range>  plan the files of this range against the working tree, to try a branch's diff
//   --slice <k/n>   check only the k-th of n slices of the selected graphs
//   --plan          print the plan and check nothing
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  FORK_TYPE_TOOLING,
  importClosure,
  planTestTypes,
  sliceTestTypes,
  TYPES_CONCURRENCY,
  UPSTREAM_TYPE_TOOLING_ENTRIES,
} from "./gate-parts.mjs";

const root = realpathSync(process.cwd());
const manifest = JSON.parse(readFileSync(new URL("../nucleo.json", import.meta.url), "utf8"));
const RUNNER = "scripts/run-tsgo-core-test-shards.mjs";
const SHOWN = 200;

const say = (line) => console.log("[test-types] " + line);
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const lines = (text) =>
  text
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

function git(args) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return r.status === 0 ? r.stdout.trim() : null;
}

const commitOf = (ref) => git(["rev-parse", "--verify", "--quiet", ref + "^{commit}"]);

function defaultBase() {
  const branch = manifest.distroBranch;
  if (process.env.GITHUB_ACTIONS === "true") {
    return branch;
  }
  return [manifest.fork.remote + "/" + branch, branch].find(commitOf) || null;
}

// The changed files and where they were measured from; paths is null when nothing can be compared.
function changedPaths() {
  const range = arg("--diff");
  if (range) {
    const out = git(["diff", "--no-renames", "--name-only", range]);
    return { paths: out === null ? null : lines(out), from: range };
  }
  const base = arg("--base") || process.env.NUCLEO_TYPES_BASE || defaultBase();
  if (!base) {
    return { paths: null, from: "no base branch to compare against" };
  }
  let since = git(["merge-base", base, "HEAD"]);
  if (!since) {
    return { paths: null, from: "no commit in common with " + base };
  }
  let from = base + " where HEAD left it (" + since.slice(0, 11) + ")";
  if (since === git(["rev-parse", "HEAD"])) {
    since = commitOf(manifest.pinnedCommit);
    if (!since) {
      return { paths: null, from: "HEAD is " + base + " and the pin is not in this clone" };
    }
    from = "the pin " + since.slice(0, 11) + ", because HEAD is " + base + " itself";
  }
  const out = git(["diff", "--no-renames", "--name-only", since]);
  return { paths: out === null ? null : lines(out), from };
}

const upstream = (file) => import(pathToFileURL(join(root, file)).href);

// Upstream's test graphs, in its order: the core test shards, the plugin test graph and the root
// test partitions, which together are what its check:test-types checks.
async function registry() {
  const lib = await upstream("scripts/lib/tsgo-core-test-shards.mts");
  const graphs = [
    ...lib.TSGO_CORE_TEST_SHARDS.map((s) => ({ name: "core-test-" + s.name, config: s.config })),
    ...lib.TSGO_CI_ADDITIONAL_GRAPHS.filter((g) => g.name === "extensions-test"),
    ...lib.TSGO_ROOT_TEST_SHARDS,
  ];
  return {
    graphs,
    distDependent: [
      ...new Set(lib.TSGO_CORE_TEST_DIST_DEPENDENT_FILES.map((e) => "core-test-" + e.shard)),
    ],
    roots: new Set(lib.TSGO_ROOT_TEST_SHARDS.map((s) => s.name)),
  };
}

// Every test graph's compiler inputs, from upstream's own listing, a few graphs at a time.
async function listFiles(graphs) {
  const { readTsconfigFileMembership } = await upstream("scripts/check-tsgo-core-boundary.mts");
  const normalize = (file) => {
    const n = file.trim().replaceAll("\\", "/");
    return n.startsWith(root + "/") ? n.slice(root.length + 1) : n;
  };
  const queue = [...graphs];
  const out = [];
  const width = Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2)));
  await Promise.all(
    Array.from({ length: width }, async () => {
      for (let graph = queue.shift(); graph; graph = queue.shift()) {
        const files = await readTsconfigFileMembership(graph.config, root);
        out.push({ name: graph.name, files: files.map(normalize) });
      }
    }),
  );
  return out;
}

function report(plan, from, paths) {
  say(paths.length + " changed files, from " + from);
  const owners = new Map();
  for (const [name, files] of plan.reasons || []) {
    for (const file of files) {
      owners.set(file, [...(owners.get(file) || []), name]);
    }
  }
  const rows = [
    ...plan.classified.all.map((p) => "  all    " + p.file + " (" + p.why + ")"),
    ...plan.classified.members.map(
      (file) =>
        "  " +
        (owners.has(file)
          ? "graph  " + file + " -> " + owners.get(file).join(", ")
          : "none   " + file + " (in no test graph)"),
    ),
    ...plan.classified.neutral.map((p) => "  none   " + p.file + " (" + p.why + ")"),
  ];
  for (const row of rows.slice(0, SHOWN)) {
    console.log(row);
  }
  if (rows.length > SHOWN) {
    console.log("  ... and " + (rows.length - SHOWN) + " more");
  }
  if (plan.why) {
    say("every graph, because " + plan.why);
  }
}

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: "inherit" });
    const stop = (signal) => child.kill(signal);
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    child.on("close", (code, signal) => {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      resolve(code ?? (signal ? 128 : 1));
    });
  });
}

// The --slice k/n this run checks, or null for the whole selection.
function sliceArg() {
  const text = arg("--slice");
  if (text === undefined) {
    return null;
  }
  const m = /^(\d+)\/(\d+)$/.exec(text);
  const slice = m && { k: Number(m[1]), n: Number(m[2]) };
  if (!slice || !(slice.n >= 1 && slice.k >= 1 && slice.k <= slice.n)) {
    throw new Error("--slice wants k/n with 1 <= k <= n, got " + JSON.stringify(text));
  }
  return slice;
}

async function main() {
  const started = Date.now();
  const slice = sliceArg();
  const { paths, from } = changedPaths();
  if (paths && !paths.length) {
    say("no changed files, from " + from + "; no test graph applies");
    return 0;
  }
  const { graphs, distDependent, roots } = await registry();
  const testGraphs = graphs.map((g) => g.name);
  const read = (file) => {
    try {
      return readFileSync(join(root, file), "utf8");
    } catch {
      return null;
    }
  };
  const plan = paths
    ? await planTestTypes({
        paths,
        forkOwnedPaths: manifest.forkOwnedPaths || [],
        tooling: new Set([
          ...FORK_TYPE_TOOLING,
          ...importClosure(UPSTREAM_TYPE_TOOLING_ENTRIES, read),
        ]),
        exists: (file) => existsSync(join(root, file)),
        testGraphs,
        distDependent,
        inventory: () => listFiles(graphs),
      })
    : {
        mode: "all",
        graphs: testGraphs,
        classified: { all: [], members: [], neutral: [] },
        why: from,
      };
  report(plan, from, paths || []);
  const planned = Math.round((Date.now() - started) / 1000);
  if (!plan.graphs.length) {
    say("no test graph applies; nothing to type-check (planned in " + planned + "s)");
    return 0;
  }
  say(
    plan.graphs.length +
      " of " +
      testGraphs.length +
      " test graphs apply (planned in " +
      planned +
      "s): " +
      plan.graphs.join(", "),
  );
  let mine = plan.graphs;
  if (slice) {
    const slices = sliceTestTypes(plan.graphs, slice.n, { distDependent, serial: [...roots] });
    slices.forEach((members, i) => {
      say(
        "  slice " +
          (i + 1) +
          "/" +
          slice.n +
          (i + 1 === slice.k ? " (this part)" : "") +
          ": " +
          (members.length ? members.join(", ") : "none"),
      );
    });
    mine = slices[slice.k - 1];
    if (!mine.length) {
      say(
        "slice " +
          slice.k +
          "/" +
          slice.n +
          " gets none of the " +
          plan.graphs.length +
          " graphs; nothing to type-check here",
      );
      return 0;
    }
  }
  say(
    "checking " +
      mine.length +
      (slice ? " in slice " + slice.k + "/" + slice.n : "") +
      ": " +
      mine.join(", "),
  );
  if (process.argv.includes("--plan")) {
    return 0;
  }
  // Upstream checks a batch holding a root partition one graph at a time, so those run on their own.
  const others = mine.filter((name) => !roots.has(name));
  const rootGraphs = mine.filter((name) => roots.has(name));
  const runs = [];
  if (others.length) {
    runs.push([
      RUNNER,
      "--ci-graphs-json",
      JSON.stringify(others),
      "--concurrency",
      String(TYPES_CONCURRENCY),
    ]);
  }
  if (rootGraphs.length) {
    runs.push([RUNNER, "--ci-graphs-json", JSON.stringify(rootGraphs)]);
  }
  let code = 0;
  for (const args of runs) {
    const t = Date.now();
    say("$ node " + args.join(" "));
    const rc = await run(args);
    say("rc=" + rc + " in " + Math.round((Date.now() - t) / 1000) + "s");
    if (rc !== 0 && code === 0) {
      code = rc;
    }
    // A watchdog or a signal admits no further compiler, as upstream's runner itself does.
    if (rc === 124 || rc >= 128) {
      break;
    }
  }
  say((code === 0 ? "green" : "red") + " in " + Math.round((Date.now() - started) / 1000) + "s");
  return code;
}

process.exitCode = await main();
