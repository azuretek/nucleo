import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  MAX_TOUCHED,
  REPO_ROOT,
  changedFiles,
  contractProblems,
  decide,
  dispatchBody,
  readContract,
  touchedPaths,
} from "./client-contract.mjs";

const SCRIPT = fileURLToPath(new URL("./client-contract.mjs", import.meta.url));

const CONTRACT = {
  repo: "azuretek/nucleo-client",
  event: "nucleo-release",
  paths: [
    { path: "ui/index.html", for: ["gateway-identity.json"], why: "the payload marker" },
    { path: "ui/src/styles/", for: ["tokens.json"], why: "borrowed classes" },
  ],
};

test("the manifest's client contract is valid and every path it lists is in the tree", () => {
  const contract = readContract();
  const problems = contractProblems(contract, {
    exists: (p) => existsSync(path.join(REPO_ROOT, p)),
    isDir: (p) => statSync(path.join(REPO_ROOT, p)).isDirectory(),
  });
  assert.deepEqual(problems, []);
  assert.ok(contract.paths.length >= 10, "the list names the files the app depends on");
  for (const p of [
    "ui/src/lib/product-identity.ts",
    "ui/index.html",
    "packages/gateway-protocol/src/connect-error-details.ts",
  ]) {
    assert.ok(
      contract.paths.some((e) => e.path === p),
      p + " is a client contract",
    );
  }
});

test("a listed file that moved, a duplicate, a bad repo and an entry with no reason are each named", () => {
  const bad = {
    repo: "nucleo-client",
    event: "Nucleo Release",
    paths: [
      { path: "ui/index.html", for: ["gateway-identity.json"], why: "x" },
      { path: "ui/index.html", for: ["gateway-identity.json"], why: "x" },
      { path: "ui/gone.ts", for: ["pairing.json"], why: "x" },
      { path: "/etc/passwd", for: ["pairing.json"], why: "x" },
      { path: "ui/src/styles", for: ["tokens"], why: " " },
    ],
  };
  const problems = contractProblems(bad, {
    exists: (p) => p !== "ui/gone.ts",
    isDir: (p) => p === "ui/src/styles",
  });
  const text = problems.join("\n");
  assert.match(text, /repo must be owner\/name/);
  assert.match(text, /event must be a lower-case dispatch type/);
  assert.match(text, /ui\/index\.html is listed twice/);
  assert.match(text, /ui\/gone\.ts is not in the tree/);
  assert.match(text, /path must be relative/);
  assert.match(text, /for must name the app's core\/spec files/);
  assert.match(text, /has no why/);
  assert.match(text, /is a directory; list it with a trailing \//);
  assert.deepEqual(contractProblems(undefined), ["nucleo.json has no clientContract block"]);
});

test("a file matches its own entry and a directory entry matches what is under it, and nothing else", () => {
  const changed = [
    "ui/index.html",
    "ui/index.htmlx",
    "ui/src/styles/base.css",
    "ui/src/stylesheet.css",
    "README.md",
    "ui/src/styles/deep/x.css",
  ];
  assert.deepEqual(touchedPaths(CONTRACT, changed), [
    "ui/index.html",
    "ui/src/styles/base.css",
    "ui/src/styles/deep/x.css",
  ]);
});

test("the app is told when a contract file changed or there is nothing to compare with, and not otherwise", () => {
  assert.deepEqual(decide(CONTRACT, ["README.md", "distro/nucleo.json"]), {
    dispatch: false,
    touched: [],
    reason: "this release changed none of the 2 client contract paths",
  });
  const hit = decide(CONTRACT, ["ui/index.html", "README.md"]);
  assert.equal(hit.dispatch, true);
  assert.deepEqual(hit.touched, ["ui/index.html"]);
  assert.match(hit.reason, /changed 1 client contract file$/);
  assert.equal(decide(CONTRACT, null).dispatch, true);
});

test("the dispatch body is the event the app listens for, within GitHub's payload limits", () => {
  const touched = Array.from({ length: MAX_TOUCHED + 5 }, (_, i) => "ui/src/styles/" + i + ".css");
  const body = dispatchBody(CONTRACT, {
    tag: "v0.0.1-dev.9.aaaaaaaaaa",
    commit: "a".repeat(40),
    touched,
  });
  assert.equal(body.event_type, "nucleo-release");
  assert.deepEqual(Object.keys(body.client_payload), ["tag", "commit", "touched", "rehearsal"]);
  assert.ok(
    Object.keys(body.client_payload).length <= 10,
    "GitHub accepts at most ten client_payload properties",
  );
  assert.equal(body.client_payload.touched.length, MAX_TOUCHED);
  assert.equal(body.client_payload.rehearsal, false);
  assert.equal(
    dispatchBody(CONTRACT, { tag: "t", commit: "c", touched: [], rehearsal: true }).client_payload
      .rehearsal,
    true,
  );
});

// A checkout with a manifest and two commits: the second changes one contract file and one that is not.
function fixtureTree() {
  const root = mkdtempSync(path.join(os.tmpdir(), "nucleo-client-contract-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const put = (rel, text) => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  put(
    "distro/nucleo.json",
    JSON.stringify({ fork: { repo: "example/fork" }, clientContract: CONTRACT }),
  );
  put("ui/index.html", "<html data-openclaw-control-ui-build-id>");
  put("ui/src/styles/base.css", ".a{}");
  put("README.md", "one");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  put("ui/index.html", "<html data-openclaw-control-ui-build-id data-x>");
  put("README.md", "two");
  git("commit", "-q", "-am", "head");
  return { root, base, head: git("rev-parse", "HEAD"), git };
}

function run(root, args, env = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args, "--root", root], {
    encoding: "utf8",
    env: { ...process.env, NUCLEO_CLIENT_TRAIN_TOKEN: "", GITHUB_STEP_SUMMARY: "", ...env },
  });
  return { code: r.status, out: r.stdout + r.stderr };
}

test("the diff between two commits is what the decision reads", () => {
  const { root, base, head } = fixtureTree();
  try {
    assert.deepEqual(changedFiles({ root, base, head }).toSorted(), ["README.md", "ui/index.html"]);
    assert.throws(() => changedFiles({ root, base: "nope", head }), /cannot read what changed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dispatch names what it would send, and with no token says the train is not connected and holds nothing up", () => {
  const { root, base, head } = fixtureTree();
  try {
    const dry = run(root, [
      "dispatch",
      "--tag",
      "v0.0.1-dev.2.aaaaaaaaaa",
      "--base",
      base,
      "--head",
      head,
      "--dry-run",
    ]);
    assert.equal(dry.code, 0, dry.out);
    assert.match(dry.out, /changed 1 client contract file since /);
    assert.match(dry.out, /would send azuretek\/nucleo-client \{"event_type":"nucleo-release"/);
    assert.ok(
      dry.out.includes('"commit":"' + head + '"'),
      "the dispatch names the release's own commit",
    );

    const inert = run(root, [
      "dispatch",
      "--tag",
      "v0.0.1-dev.2.aaaaaaaaaa",
      "--base",
      base,
      "--head",
      head,
    ]);
    assert.equal(inert.code, 0, inert.out);
    assert.match(inert.out, /::warning::the app release train is not connected/);

    const quiet = run(root, [
      "dispatch",
      "--tag",
      "v0.0.1-dev.2.aaaaaaaaaa",
      "--base",
      head,
      "--head",
      head,
    ]);
    assert.equal(quiet.code, 0, quiet.out);
    assert.match(quiet.out, /changed none of the 2 client contract paths/);
    assert.doesNotMatch(quiet.out, /would send|not connected/);

    const rehearsal = run(root, [
      "dispatch",
      "--tag",
      "v0.0.1-dev.2.aaaaaaaaaa",
      "--base",
      head,
      "--head",
      head,
      "--dry-run",
      "--rehearsal",
    ]);
    assert.match(rehearsal.out, /"rehearsal":true/, "a rehearsal is sent whatever the diff says");

    assert.equal(run(root, ["dispatch"]).code, 2, "the release tag is required");
    assert.equal(run(root, ["dispatch", "--tag", "t", "--base", "nope"]).code, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check refuses a contract whose file the tree no longer has", () => {
  const { root, git } = fixtureTree();
  try {
    assert.equal(run(root, ["check"]).code, 0);
    git("rm", "-q", "ui/index.html");
    const r = run(root, ["check"]);
    assert.equal(r.code, 1);
    assert.match(r.out, /ui\/index\.html is not in the tree/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The release job is where the train starts: after the dev release is published, with the tag that
// step published, and with the token minted only when the App's secrets are set.
test("the release job tells the app after it publishes, naming the release it published", () => {
  const raw = readFileSync(new URL("../../.github/workflows/distro.yml", import.meta.url), "utf8");
  const workflow = parse(raw);
  const steps = workflow.jobs.release.steps;
  const at = (pred) => steps.findIndex(pred);
  const publish = at((s) => s.run === "node distro/scripts/nucleo.mjs release-dev");
  const mint = at((s) => String(s.uses || "").startsWith("actions/create-github-app-token@"));
  const tell = at((s) =>
    String(s.run || "").includes("distro/scripts/client-contract.mjs dispatch"),
  );
  assert.ok(publish >= 0 && mint > publish && tell > mint, "publish, then mint, then dispatch");
  assert.equal(steps[publish].id, "publish");
  assert.match(steps[tell].env.TAG, /steps\.publish\.outputs\.tag/);
  assert.match(steps[tell].env.NUCLEO_CLIENT_TRAIN_TOKEN, /steps\.[a-z-]+\.outputs\.token/);
  assert.match(String(steps[mint].if), /RELEASE_TRAIN_APP_CONFIGURED == 'true'/);
  assert.match(
    workflow.jobs.release.env.RELEASE_TRAIN_APP_CONFIGURED,
    /secrets\.RELEASE_TRAIN_APP_KEY != ''/,
  );
  assert.match(
    String(steps[mint].uses),
    /@[0-9a-f]{40}$/,
    "an action is pinned by commit, as every other one here",
  );
  assert.match(
    raw,
    /create-github-app-token@[0-9a-f]{40} # v\d/,
    "the pin names the version it is",
  );
  assert.equal(steps[mint].with["permission-contents"], "write");
});
