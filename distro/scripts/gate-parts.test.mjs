import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkParts,
  classifyTestTypePaths,
  FORK_TYPE_TOOLING,
  importClosure,
  lintCommands,
  parsePart,
  planTestTypes,
  sliceFiles,
  sliceTestTypes,
  TEST_TYPES_SCRIPT,
  TYPES_CONCURRENCY,
  TYPES_GRAPH_DEFAULT,
  TYPES_GRAPH_SECONDS,
  TYPES_MS,
  UPSTREAM_TYPE_TOOLING_ENTRIES,
  wholeLintCommands,
} from "./gate-parts.mjs";

const cli = fileURLToPath(new URL("./gate-parts.mjs", import.meta.url));

test("a part names its selectors and refuses anything else", () => {
  assert.deepEqual(parsePart("tests", "node,vitest:1/2"), {
    node: true,
    e2e: false,
    vitest: { k: 1, n: 2 },
    repo: null,
  });
  assert.deepEqual(parsePart("lint", "core:2/5,rest"), {
    rest: true,
    types: null,
    core: { k: 2, n: 5 },
    extensions: null,
  });
  assert.deepEqual(parsePart("lint", "extensions:3/4,types"), {
    rest: false,
    types: { k: 1, n: 1 },
    core: null,
    extensions: { k: 3, n: 4 },
  });
  assert.deepEqual(parsePart("lint", "types:2/3").types, { k: 2, n: 3 });
  const bad = [
    ["tests", "lint"],
    ["tests", "e2e:1/2"],
    ["tests", "vitest:3/2"],
    ["tests", "vitest:0/2"],
    ["tests", "node,node"],
    ["tests", ""],
    ["tests", "core:1/5"],
    ["lint", "node"],
    ["lint", "rest:1/2"],
    ["lint", "types:3/2"],
    ["lint", "types:0/3"],
    ["lint", "typesother"],
    ["build", "core"],
  ];
  for (const [step, text] of bad) {
    assert.throws(() => parsePart(step, text), undefined, step + " " + text);
  }
});

test("slices deal every file to exactly one part, once, in manifest order", () => {
  const files = ["c", "a", "b", "a", "d", "e"];
  const slices = [1, 2, 3].map((k) => sliceFiles(files, { k, n: 3 }));
  assert.deepEqual(slices, [["c", "d"], ["a", "e"], ["b"]]);
  assert.deepEqual(slices.flat().sort(), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(sliceFiles(files), ["c", "a", "b", "d", "e"]);
});

test("a part list that leaves work out or runs it twice is refused", () => {
  const tests = ["node,vitest:1/2", "vitest:2/2", "repo:1/2", "repo:2/2", "e2e"];
  assert.deepEqual(checkParts("tests", tests), []);
  assert.deepEqual(checkParts("tests", ["node,vitest,repo,e2e"]), []);
  assert.deepEqual(
    checkParts("lint", [
      "core:1/2,extensions:1/3",
      "core:2/2,extensions:2/3",
      "extensions:3/3,rest",
      "types",
    ]),
    [],
  );
  assert.deepEqual(checkParts("lint", ["core,extensions,rest,types"]), []);
  const cases = [
    ["tests", ["vitest:1/2", "repo", "e2e", "node"], /vitest slices must be 1..2 once each/],
    ["tests", ["vitest", "vitest", "repo", "e2e", "node"], /vitest slices must be 1..1 once each/],
    [
      "tests",
      ["vitest:1/2", "vitest:2/3", "vitest:3/3", "repo", "e2e", "node"],
      /vitest must be split one way/,
    ],
    ["tests", ["vitest", "repo", "node"], /e2e must be in exactly one part, found 0/],
    ["tests", ["vitest", "repo", "e2e", "node,e2e"], /e2e must be in exactly one part, found 2/],
    ["tests", ["vitest", "e2e", "node"], /repo must be split one way, found none/],
    ["tests", [], /non-empty/],
    [
      "lint",
      ["core:1/5", "core:2/5", "core:3/5", "core:4/5", "extensions,rest,types"],
      /core slices must be 1..5 once each, found 1,2,3,4/,
    ],
    ["lint", ["core", "extensions"], /rest must be in exactly one part, found 0/],
    ["lint", ["core,extensions,rest"], /types must be split one way, found none/],
    [
      "lint",
      ["core,extensions,rest,types", "types"],
      /types slices must be 1..1 once each, found 1,1/,
    ],
    [
      "lint",
      ["core,extensions,rest,types:1/3", "types:3/3"],
      /types slices must be 1..3 once each, found 1,3/,
    ],
    ["lint", ["core,extensions,rest,types:1/2", "types:2/3"], /types must be split one way/],
    ["lint", undefined, /non-empty/],
  ];
  for (const [step, parts, why] of cases) {
    assert.match(checkParts(step, parts).join("\n"), why, JSON.stringify(parts));
  }
});

test("a lint part runs its share through upstream's shard runner with upstream's hosted flags", () => {
  const shards = ["--import", "tsx", "scripts/run-oxlint-shards.mts"];
  assert.deepEqual(lintCommands("core:2/5,extensions:2/6"), [
    ["node", [...shards, "--only=core", "--split-core", "--core-stripe=2/5", "--threads=1"]],
    ["node", [...shards, "--only=extensions", "--extension-stripe=2/6", "--threads=1"]],
  ]);
  assert.deepEqual(lintCommands("extensions:6/6,rest"), [
    ["node", [...shards, "--only=extensions", "--extension-stripe=6/6", "--threads=1"]],
    ["pnpm", ["run", "lint", "--only=scripts", "--threads=1"]],
  ]);
});

test("the types part runs the scoped test type-check, bounded, on CI and on the assembly host", () => {
  const types = ["node", ["--import", "tsx", TEST_TYPES_SCRIPT], { timeoutMs: TYPES_MS }];
  assert.deepEqual(lintCommands("types"), [types]);
  // A slice runs the same check on its own share of the selection, under the same bound.
  assert.deepEqual(lintCommands("types:2/3"), [
    ["node", ["--import", "tsx", TEST_TYPES_SCRIPT, "--slice", "2/3"], { timeoutMs: TYPES_MS }],
  ]);
  assert.deepEqual(lintCommands("types:1/1"), [types]);
  assert.equal(lintCommands("core:1/5,types").length, 2);
  assert.deepEqual(lintCommands("core:1/5,types")[1], types);
  // The assembly host runs the whole step: upstream's lint, then the same scoped selection.
  const whole = wholeLintCommands();
  assert.deepEqual(
    whole.map(([bin, args]) => [bin, args]),
    [
      ["pnpm", ["run", "lint"]],
      ["node", ["--import", "tsx", TEST_TYPES_SCRIPT]],
    ],
  );
  assert.ok(whole[1][2].timeoutMs >= TYPES_MS);
});

// Upstream's 34 test graphs in its order, as the measured cost table names them.
const ALL = Object.keys(TYPES_GRAPH_SECONDS);
const SLICING = {
  distDependent: ["core-test-agents-root"],
  serial: ALL.filter((name) => name.startsWith("test-root-")),
};
const load = (slice) =>
  slice.reduce(
    (sum, name) =>
      sum + TYPES_GRAPH_SECONDS[name] / (SLICING.serial.includes(name) ? 1 : TYPES_CONCURRENCY),
    0,
  );

function assertSplit(selection, slices, n) {
  assert.equal(slices.length, n);
  const dealt = slices.flat();
  assert.equal(new Set(dealt).size, dealt.length, "a graph is in two slices");
  assert.deepEqual(dealt.toSorted(), [...new Set(selection)].toSorted(), "union is the selection");
  for (const slice of slices) {
    assert.deepEqual(
      slice,
      selection.filter((name) => slice.includes(name)),
      "upstream's order",
    );
  }
}

test("the types slices split the selection, each graph once, the same way every time", () => {
  assert.equal(ALL.length, 34);
  for (const n of [1, 2, 3, 4]) {
    const slices = sliceTestTypes(ALL, n, SLICING);
    assertSplit(ALL, slices, n);
    assert.deepEqual(sliceTestTypes([...ALL], n, SLICING), slices, "deterministic");
  }
  for (const selection of [
    ALL.slice(5, 24),
    ALL.filter((_, i) => i % 3 === 0),
    ["extensions-test"],
  ]) {
    assertSplit(selection, sliceTestTypes(selection, 3, SLICING), 3);
  }
  assert.throws(() => sliceTestTypes(ALL, 0, SLICING), /out of range/);
});

test("the graph that builds the typed runtime dist checks alone, and the rest are balanced", () => {
  const [dist, ...others] = sliceTestTypes(ALL, 3, SLICING);
  assert.deepEqual(dist, ["core-test-agents-root"]);
  const loads = others.map(load);
  const largest = Math.max(...ALL.slice(1).map((name) => load([name])));
  assert.ok(Math.max(...loads) - Math.min(...loads) <= largest, String(loads));
  // Without it, every slice shares the work.
  const noDist = ALL.filter((name) => name !== "core-test-agents-root");
  const spread = sliceTestTypes(noDist, 3, SLICING);
  assert.ok(spread.every((slice) => slice.length > 0));
  const spreadLoads = spread.map(load);
  assert.ok(Math.max(...spreadLoads) - Math.min(...spreadLoads) <= largest, String(spreadLoads));
  // One part checks everything, the dist graph with the rest, as the assembly host does.
  assert.deepEqual(sliceTestTypes(ALL, 1, SLICING), [ALL]);
  // A graph the table does not know yet costs the default, and is still dealt once.
  const added = [...ALL, "core-test-new"];
  const withNew = sliceTestTypes(added, 3, SLICING);
  assertSplit(added, withNew, 3);
  assert.ok(TYPES_GRAPH_DEFAULT > 0);
});

test("a slice the selection does not reach is empty, so its part checks nothing", () => {
  assert.deepEqual(sliceTestTypes([], 3, SLICING), [[], [], []]);
  assert.deepEqual(sliceTestTypes(["core-test-ui-app"], 3, SLICING), [
    ["core-test-ui-app"],
    [],
    [],
  ]);
  // The dist graph keeps slice 1 to itself even when it is all the change reaches.
  assert.deepEqual(sliceTestTypes(["core-test-agents-root"], 3, SLICING), [
    ["core-test-agents-root"],
    [],
    [],
  ]);
  assert.deepEqual(
    sliceTestTypes(["core-test-agents-root", "core-test-ui-app", "test-root-e2e"], 3, SLICING),
    [["core-test-agents-root"], ["test-root-e2e"], ["core-test-ui-app"]],
  );
});

// A small stand-in for upstream's graphs and their file listings.
const GRAPHS = [
  "core-test-agents-root",
  "core-test-gateway-root",
  "core-test-ui-app",
  "core-test-ui-chat",
  "extensions-test",
  "test-root-other",
];
const LISTING = [
  {
    name: "core-test-agents-root",
    files: ["src/agents/run.ts", "src/agents/run.test.ts", "src/shared/util.ts"],
  },
  {
    name: "core-test-gateway-root",
    files: ["src/gateway/server.ts", "src/gateway/server.test.ts", "src/shared/util.ts"],
  },
  {
    name: "core-test-ui-app",
    files: [
      "ui/src/app/app.ts",
      "ui/src/app/app.test.ts",
      "ui/src/i18n/en.json",
      "src/shared/util.ts",
    ],
  },
  { name: "core-test-ui-chat", files: ["ui/src/chat/chat.ts", "ui/src/chat/chat.test.ts"] },
  { name: "extensions-test", files: ["extensions/a/index.ts", "extensions/a/index.test.ts"] },
  { name: "test-root-other", files: ["test/x.e2e.test.ts", ".github/actions/a/tool.mjs"] },
];
const FORK_OWNED = ["distro", ".github/workflows/distro.yml", "README.md", ".github/CODEOWNERS"];

function planFor(paths, { listing = LISTING } = {}) {
  let listed = 0;
  const run = planTestTypes({
    paths,
    forkOwnedPaths: FORK_OWNED,
    tooling: new Set([...FORK_TYPE_TOOLING, "scripts/run-tsgo.mts"]),
    exists: (file) => file !== "src/removed.ts",
    testGraphs: GRAPHS,
    distDependent: ["core-test-agents-root"],
    inventory: () => {
      listed++;
      if (listing instanceof Error) {
        throw listing;
      }
      return listing;
    },
  });
  return run.then((plan) => ({ ...plan, listed }));
}

test("a docs-only or distro-only change selects no test graph, without listing any", async () => {
  const plan = await planFor([
    "docs/web/control-ui/settings.md",
    "distro/docs/DISTRO.md",
    "README.md",
    "ui/src/styles/activity.css",
    "distro/patches/feat__activity-history.json",
    "distro/scripts/gate-report.mjs",
    ".github/CODEOWNERS",
  ]);
  assert.equal(plan.mode, "none");
  assert.deepEqual(plan.graphs, []);
  assert.equal(plan.listed, 0);
  assert.equal(plan.classified.neutral.length, 7);
});

test("a Control UI change selects only the graphs that list the file", async () => {
  assert.deepEqual((await planFor(["ui/src/app/app.ts"])).graphs, ["core-test-ui-app"]);
  assert.deepEqual((await planFor(["ui/src/app/app.test.ts", "ui/src/chat/chat.ts"])).graphs, [
    "core-test-ui-app",
    "core-test-ui-chat",
  ]);
  // A data file reaches a graph only when its listing names it, as an imported JSON file does.
  assert.deepEqual((await planFor(["ui/src/i18n/en.json"])).graphs, ["core-test-ui-app"]);
  const baseline = await planFor(["ui/src/i18n/.i18n/raw-copy-baseline.json"]);
  assert.equal(baseline.mode, "none");
  assert.deepEqual(baseline.unowned, ["ui/src/i18n/.i18n/raw-copy-baseline.json"]);
});

test("a src change selects its graphs, and the graph that imports the built dist", async () => {
  const server = await planFor(["src/gateway/server.ts"]);
  assert.equal(server.mode, "changed");
  assert.deepEqual(server.graphs, ["core-test-agents-root", "core-test-gateway-root"]);
  assert.deepEqual(server.reasons.get("core-test-agents-root"), ["src/gateway/server.ts"]);
  // A test file is never in the runtime build, so it reaches only the graphs that list it.
  assert.deepEqual((await planFor(["src/gateway/server.test.ts"])).graphs, [
    "core-test-gateway-root",
  ]);
  assert.deepEqual((await planFor(["src/shared/util.ts"])).graphs, [
    "core-test-agents-root",
    "core-test-gateway-root",
    "core-test-ui-app",
  ]);
  assert.deepEqual((await planFor(["extensions/a/index.ts"])).graphs, ["extensions-test"]);
  assert.deepEqual((await planFor([".github/actions/a/tool.mjs"])).graphs, ["test-root-other"]);
});

test("compiler configuration, the type-check tooling and a deletion select every graph", async () => {
  for (const file of [
    "tsconfig.json",
    "test/tsconfig/tsconfig.core.test.ui-app.json",
    "ui/package.json",
    "pnpm-lock.yaml",
    "patches/some-dependency.patch",
    "src/types/global.d.ts",
    "vitest.config.ts",
    "src/removed.ts",
    "scripts/run-tsgo.mts",
    "distro/scripts/gate-parts.mjs",
    "distro/scripts/test-types.mjs",
    "distro/nucleo.json",
    ".github/workflows/distro.yml",
  ]) {
    const plan = await planFor(["docs/a.md", file, "ui/src/app/app.ts"]);
    assert.equal(plan.mode, "all", file);
    assert.deepEqual(plan.graphs, GRAPHS, file);
    assert.equal(plan.listed, 0, file);
    assert.deepEqual(
      plan.classified.all.map((p) => p.file),
      [file],
    );
  }
});

test("a listing that fails, misses a graph or names a fork-owned file selects every graph", async () => {
  const failed = await planFor(["ui/src/app/app.ts"], { listing: new Error("tsgo exited 1") });
  assert.equal(failed.mode, "all");
  assert.match(failed.why, /tsgo exited 1/);
  const short = await planFor(["ui/src/app/app.ts"], { listing: LISTING.slice(1) });
  assert.equal(short.mode, "all");
  assert.match(short.why, /no file listing for core-test-agents-root/);
  const forkListed = LISTING.map((graph) =>
    graph.name === "core-test-ui-chat"
      ? { name: graph.name, files: [...graph.files, "distro/scripts/helper.mjs"] }
      : graph,
  );
  const fork = await planFor(["ui/src/app/app.ts"], { listing: forkListed });
  assert.equal(fork.mode, "all");
  assert.match(fork.why, /core-test-ui-chat lists the fork-owned distro\/scripts\/helper.mjs/);
});

test("the tooling closure follows every relative module path the runner names", () => {
  const files = {
    "scripts/a.mjs":
      'import "./b.mts";\nawait import("./lib/c.mjs");\nshim({ implementation: "./d.mts" });',
    "scripts/b.mts": 'import fs from "node:fs";\nimport "../outside.mjs";\nimport "./a.mjs";',
    "scripts/lib/c.mjs": 'export * from "../../src/shared/e.ts";',
    "scripts/d.mts": "",
    "src/shared/e.ts": "",
  };
  const closure = importClosure(["scripts/a.mjs"], (file) => files[file] ?? null);
  assert.deepEqual([...closure].toSorted(), Object.keys(files).toSorted());
  const kinds = classifyTestTypePaths(["src/shared/e.ts"], {
    tooling: closure,
    exists: () => true,
  });
  assert.deepEqual(
    kinds.all.map((p) => p.file),
    ["src/shared/e.ts"],
  );
});

test("every tooling entry the plan names exists, so a rename cannot empty the closure", () => {
  const repo = fileURLToPath(new URL("../..", import.meta.url));
  const upstreamTree = fs.existsSync(path.join(repo, "scripts/run-tsgo-core-test-shards.mjs"));
  for (const file of FORK_TYPE_TOOLING) {
    assert.ok(fs.existsSync(path.join(repo, file)), file);
  }
  if (upstreamTree) {
    for (const file of UPSTREAM_TYPE_TOOLING_ENTRIES) {
      assert.ok(fs.existsSync(path.join(repo, file)), file);
    }
  }
});

test("the workflow compares a push with the commit main held before it", () => {
  // Without it a push to main compares with the pin, which selects every graph on every merge.
  const workflow = fs.readFileSync(
    fileURLToPath(new URL("../../.github/workflows/distro.yml", import.meta.url)),
    "utf8",
  );
  const lint = workflow.slice(workflow.indexOf("      - name: lint\n"));
  assert.match(
    lint.slice(0, lint.indexOf("run: node distro/scripts/nucleo.mjs gate lint")),
    /NUCLEO_TYPES_BASE: \$\{\{ github\.event_name == 'push' && github\.event\.before \|\| '' \}\}/,
  );
});

test("only the rest part matches the workflow's once-only checks", () => {
  // distro.yml runs the manifest, publish-scan and tooling checks where the part contains 'rest'.
  const selectors = Object.keys(parsePart("lint", "rest"));
  assert.deepEqual(
    selectors.filter((kind) => kind.includes("rest")),
    ["rest"],
  );
});

test("the matrix comes from the manifest and an incomplete list fails the workflow", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-parts-matrix-"));
  try {
    const manifest = path.join(root, "manifest.json");
    const env = { ...process.env, NUCLEO_MANIFEST: manifest };
    const matrix = (step) =>
      spawnSync(process.execPath, [cli, "--matrix", step], { encoding: "utf8", env });
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        testParts: ["node,vitest", "repo:1/2", "repo:2/2", "e2e"],
        lintParts: ["core,extensions:1/2,types", "extensions:2/2,rest"],
      }),
    );
    const ok = matrix("tests");
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout), ["node,vitest", "repo:1/2", "repo:2/2", "e2e"]);
    const lint = matrix("lint");
    assert.equal(lint.status, 0, lint.stderr);
    assert.deepEqual(JSON.parse(lint.stdout), ["core,extensions:1/2,types", "extensions:2/2,rest"]);
    fs.writeFileSync(
      manifest,
      JSON.stringify({ testParts: ["node,vitest", "repo:1/2", "e2e"], lintParts: ["core,rest"] }),
    );
    const bad = matrix("tests");
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, "");
    assert.match(bad.stderr, /repo slices must be 1..2 once each/);
    const badLint = matrix("lint");
    assert.equal(badLint.status, 1);
    assert.match(badLint.stderr, /extensions must be split one way, found none/);
    assert.equal(matrix("build").status, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the shipped manifest is a complete split of both steps", () => {
  const manifest = JSON.parse(
    fs.readFileSync(fileURLToPath(new URL("../nucleo.json", import.meta.url)), "utf8"),
  );
  assert.deepEqual(checkParts("tests", manifest.testParts), []);
  assert.deepEqual(checkParts("lint", manifest.lintParts), []);
  // Each types slice is a job of its own, so no slice waits on other lint work.
  const types = manifest.lintParts.filter((part) => parsePart("lint", part).types);
  assert.ok(types.length >= 2, "types is sliced");
  for (const part of types) {
    assert.match(part, /^types(?::\d+\/\d+)?$/, part);
  }
});

// A fixture checkout with stand-ins for node and pnpm on PATH that record how the gate ran them.
function lintGateFixture(root) {
  const checkout = path.join(root, "checkout");
  const tooling = path.join(root, "tooling");
  const bin = path.join(root, "bin");
  for (const dir of [checkout, tooling, bin]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.cpSync(new URL(".", import.meta.url), path.join(tooling, "scripts"), { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  fs.writeFileSync(path.join(checkout, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "-qm", "test: pin");
  const logs = path.join(root, "logs");
  const manifest = {
    checkout,
    logs,
    pinnedCommit: git("rev-parse", "HEAD"),
    distroBranch: "main",
    gates: ["lint", "tests"],
  };
  fs.writeFileSync(path.join(tooling, "nucleo.json"), JSON.stringify(manifest));
  fs.writeFileSync(path.join(tooling, "nucleo.local.json"), JSON.stringify({ checkout, logs }));
  for (const name of ["node", "pnpm"]) {
    fs.writeFileSync(
      path.join(bin, name),
      '#!/bin/sh\necho "' +
        name +
        ' $*" >> "' +
        path.join(root, "runs") +
        '"\n' +
        'case "$*" in *' +
        '"$(cat ' +
        path.join(root, "fail") +
        ' 2>/dev/null || echo none)"' +
        '*) echo "lint reason: shard red"; exit 1;; esac\n',
    );
    fs.chmodSync(path.join(bin, name), 0o755);
  }
  const run = (part) => {
    const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH };
    delete env.GITHUB_ACTIONS;
    if (part === undefined) delete env.NUCLEO_LINT_PART;
    else env.NUCLEO_LINT_PART = part;
    return spawnSync(process.execPath, [path.join(tooling, "scripts/nucleo.mjs"), "gate", "lint"], {
      encoding: "utf8",
      timeout: 30_000,
      env,
    });
  };
  const runs = () => {
    const file = path.join(root, "runs");
    const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
    fs.rmSync(file, { force: true });
    return lines;
  };
  return { run, runs, typesScript: path.join(tooling, "scripts", "test-types.mjs") };
}

test("the lint gate step runs a part's commands, every one of them, and goes red on any", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-lint-part-"));
  try {
    const { run, runs, typesScript } = lintGateFixture(root);
    const shards = "node --import tsx scripts/run-oxlint-shards.mts";
    const whole = run(undefined);
    assert.equal(whole.status, 0, whole.stdout + whole.stderr);
    assert.deepEqual(runs(), ["pnpm run lint", "node --import tsx " + typesScript]);
    const core = run("core:2/5,extensions:2/6");
    assert.equal(core.status, 0, core.stdout + core.stderr);
    assert.match(core.stdout, /gate: lint part core:2\/5,extensions:2\/6/);
    assert.deepEqual(runs(), [
      shards + " --only=core --split-core --core-stripe=2/5 --threads=1",
      shards + " --only=extensions --extension-stripe=2/6 --threads=1",
    ]);
    const rest = run("extensions:6/6,rest");
    assert.equal(rest.status, 0, rest.stdout + rest.stderr);
    assert.deepEqual(runs(), [
      shards + " --only=extensions --extension-stripe=6/6 --threads=1",
      "pnpm run lint --only=scripts --threads=1",
    ]);
    const types = run("types");
    assert.equal(types.status, 0, types.stdout + types.stderr);
    assert.match(types.stdout, /gate: lint part types/);
    assert.deepEqual(runs(), ["node --import tsx " + typesScript]);
    const slice = run("types:3/3");
    assert.equal(slice.status, 0, slice.stdout + slice.stderr);
    assert.match(slice.stdout, /gate: lint part types:3\/3/);
    assert.deepEqual(runs(), ["node --import tsx " + typesScript + " --slice 3/3"]);
    fs.writeFileSync(path.join(root, "fail"), "test-types.mjs");
    const redTypes = run("core:1/5,types");
    assert.equal(redTypes.status, 1, redTypes.stdout + redTypes.stderr);
    assert.match(redTypes.stdout, /lint FAILED/);
    // A red type-check after a green lint stripe still turns the part red.
    assert.equal(runs().length, 2);
    fs.writeFileSync(path.join(root, "fail"), "core-stripe");
    const red = run("core:1/5,extensions:1/6");
    assert.equal(red.status, 1, red.stdout + red.stderr);
    assert.match(red.stdout, /lint FAILED/);
    assert.match(red.stdout, /gate RED/);
    assert.equal(runs().length, 2);
    const unknown = run("tests");
    assert.equal(unknown.status, 2);
    assert.match(unknown.stdout, /unknown lint part selector/);
    assert.deepEqual(runs(), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
