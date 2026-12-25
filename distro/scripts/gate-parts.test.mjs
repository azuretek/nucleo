import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkParts,
  lintCommands,
  parsePart,
  sliceFiles,
  TYPES_MS,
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
    typesother: false,
    core: { k: 2, n: 5 },
    extensions: null,
    types: null,
  });
  assert.deepEqual(parsePart("lint", "types:3/4,typesother"), {
    rest: false,
    typesother: true,
    core: null,
    extensions: null,
    types: { k: 3, n: 4 },
  });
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
    ["lint", "typesother:1/2"],
    ["lint", "types:5/4"],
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
      "core:1/2,extensions:1/3,types:1/2",
      "core:2/2,extensions:2/3",
      "extensions:3/3,rest",
      "types:2/2,typesother",
    ]),
    [],
  );
  assert.deepEqual(checkParts("lint", ["core,extensions,rest,types,typesother"]), []);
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
      ["core:1/5", "core:2/5", "core:3/5", "core:4/5", "extensions,rest,types,typesother"],
      /core slices must be 1..5 once each, found 1,2,3,4/,
    ],
    ["lint", ["core", "extensions"], /rest must be in exactly one part, found 0/],
    ["lint", ["core,extensions,rest,typesother"], /types must be split one way, found none/],
    [
      "lint",
      ["core,extensions,rest,types:1/2,typesother", "types:2/2,typesother"],
      /typesother must be in exactly one part, found 2/,
    ],
    [
      "lint",
      ["core,extensions,rest,types:1/2", "types:1/2,typesother"],
      /types slices must be 1..2/,
    ],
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

test("a types part runs upstream's test type-check stripes, bounded, with upstream's hosted flags", () => {
  const bound = { timeoutMs: TYPES_MS };
  const stripes = "scripts/run-tsgo-core-test-shards.mjs";
  assert.deepEqual(lintCommands("types:2/3"), [
    ["node", [stripes, "--stripe", "2/3", "--concurrency", "2"], bound],
  ]);
  assert.deepEqual(lintCommands("types:3/3,typesother"), [
    ["node", [stripes, "--stripe", "3/3", "--concurrency", "2"], bound],
    ["pnpm", ["run", "tsgo:extensions:test"], bound],
    ["pnpm", ["run", "tsgo:test:root"], bound],
  ]);
  // The assembly host runs the whole step: upstream's lint, then its aggregate test type-check.
  const whole = wholeLintCommands();
  assert.deepEqual(
    whole.map(([bin, args]) => [bin, args]),
    [
      ["pnpm", ["run", "lint"]],
      ["pnpm", ["run", "check:test-types"]],
    ],
  );
  assert.ok(whole[1][2].timeoutMs >= TYPES_MS);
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
        lintParts: ["core,extensions:1/2,types", "extensions:2/2,rest,typesother"],
      }),
    );
    const ok = matrix("tests");
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout), ["node,vitest", "repo:1/2", "repo:2/2", "e2e"]);
    const lint = matrix("lint");
    assert.equal(lint.status, 0, lint.stderr);
    assert.deepEqual(JSON.parse(lint.stdout), [
      "core,extensions:1/2,types",
      "extensions:2/2,rest,typesother",
    ]);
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
  return { run, runs };
}

test("the lint gate step runs a part's commands, every one of them, and goes red on any", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-lint-part-"));
  try {
    const { run, runs } = lintGateFixture(root);
    const shards = "node --import tsx scripts/run-oxlint-shards.mts";
    const whole = run(undefined);
    assert.equal(whole.status, 0, whole.stdout + whole.stderr);
    assert.deepEqual(runs(), ["pnpm run lint", "pnpm run check:test-types"]);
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
    const types = run("types:2/3,typesother");
    assert.equal(types.status, 0, types.stdout + types.stderr);
    assert.match(types.stdout, /gate: lint part types:2\/3,typesother/);
    assert.deepEqual(runs(), [
      "node scripts/run-tsgo-core-test-shards.mjs --stripe 2/3 --concurrency 2",
      "pnpm run tsgo:extensions:test",
      "pnpm run tsgo:test:root",
    ]);
    fs.writeFileSync(path.join(root, "fail"), "--stripe 1/3");
    const redTypes = run("types:1/3,typesother");
    assert.equal(redTypes.status, 1, redTypes.stdout + redTypes.stderr);
    assert.match(redTypes.stdout, /lint FAILED/);
    // Every command of the part still runs, so a red stripe never hides the graphs after it.
    assert.equal(runs().length, 3);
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
