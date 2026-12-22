import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// A fixture fork: upstream tags pin-1 and pin-2, and main carrying one patch on pin-1. The checkout is
// its own origin and upstream, so nothing leaves the machine.
const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function fixture({ upstreamEditsOurLine = false } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "nucleo-repin-"));
  roots.push(root);
  const checkout = path.join(root, "checkout");
  const tooling = path.join(checkout, "distro");
  mkdirSync(checkout);
  const git = (...args) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(path.join(checkout, "shared.txt"), "upstream line\n");
  writeFileSync(path.join(checkout, "upstream.txt"), "release one\n");
  git("add", ".");
  git("commit", "-qm", "upstream: release one");
  git("tag", "pin-1");
  const pin1 = git("rev-parse", "HEAD");
  // Upstream's next release, on its own line of history.
  git("checkout", "-qb", "upstream-line");
  writeFileSync(path.join(checkout, "upstream.txt"), "release two\n");
  if (upstreamEditsOurLine)
    writeFileSync(path.join(checkout, "shared.txt"), "upstream's own fix\n");
  git("commit", "-qam", "upstream: release two");
  git("tag", "pin-2");
  // main: the pin plus our patch, its test and the tooling.
  git("checkout", "-q", "main");
  writeFileSync(path.join(checkout, "shared.txt"), "our fix\n");
  mkdirSync(path.join(checkout, "test"));
  writeFileSync(path.join(checkout, "test", "fix.test.txt"), "proves our fix\n");
  mkdirSync(path.join(tooling, "patches"), { recursive: true });
  cpSync(new URL(".", import.meta.url), path.join(tooling, "scripts"), { recursive: true });
  const manifest = {
    pinnedTag: "pin-1",
    pinnedCommit: pin1,
    distroBranch: "main",
    fork: { remote: "origin", repo: "example/fork" },
    upstream: { remote: "upstream", repo: "example/upstream" },
  };
  writeFileSync(path.join(tooling, "nucleo.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(
    path.join(tooling, "patches", "fix__shared.json"),
    JSON.stringify({
      branch: "fix/shared",
      carriedSince: "2026-01-01",
      tests: ["test/fix.test.txt"],
    }),
  );
  writeFileSync(path.join(checkout, ".gitignore"), "distro/nucleo.local.json\nlogs/\n");
  git("add", ".");
  git("commit", "-qm", "fix: our fix to the shared line");
  git("remote", "add", "origin", checkout);
  git("remote", "add", "upstream", checkout);
  git("fetch", "-q", "origin", "main");
  writeFileSync(
    path.join(tooling, "nucleo.local.json"),
    JSON.stringify({ checkout, logs: path.join(root, "logs") }),
  );
  const nucleo = (...args) =>
    spawnSync(process.execPath, [path.join(tooling, "scripts", "nucleo.mjs"), ...args], {
      cwd: checkout,
      encoding: "utf8",
      timeout: 30_000,
    });
  return { checkout, git, nucleo };
}

test("repin merges the release into main on its own branch and moves the pin", () => {
  const { checkout, git, nucleo } = fixture();
  const r = nucleo("repin", "--tag", "pin-2");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /merged pin-2 cleanly: nucleo\/repin-pin-2/);
  assert.equal(git("rev-parse", "--abbrev-ref", "HEAD"), "nucleo/repin-pin-2");
  assert.equal(readFileSync(path.join(checkout, "upstream.txt"), "utf8"), "release two\n");
  assert.equal(readFileSync(path.join(checkout, "shared.txt"), "utf8"), "our fix\n");
  const pinned = JSON.parse(readFileSync(path.join(checkout, "distro", "nucleo.json"), "utf8"));
  assert.equal(pinned.pinnedTag, "pin-2");
  assert.equal(pinned.pinnedCommit, git("rev-parse", "pin-2^{commit}"));
  assert.equal(git("status", "--porcelain", "--untracked-files=no"), "");
  // main itself never moved: the re-pin lands by its pull request.
  assert.equal(git("rev-parse", "main"), git("rev-parse", "origin/main"));
  const v = nucleo("verify");
  assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.match(v.stdout, /patches with every test present=1\/1 failures=0/);
});

test("a conflicting repin is left in progress for a maintainer and verify refuses it", () => {
  const { nucleo } = fixture({ upstreamEditsOurLine: true });
  const r = nucleo("repin", "--tag", "pin-2");
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(
    r.stdout,
    /1 file\(s\) conflict; the merge is left in progress on nucleo\/repin-pin-2/,
  );
  assert.match(r.stdout, /^ {2}shared\.txt$/m);
  assert.match(r.stdout, /upstream-first/);
  const v = nucleo("verify");
  assert.equal(v.status, 1);
  assert.match(v.stdout, /a merge is still in progress/);
});

test("repin onto a release main already carries does nothing", () => {
  const { git, nucleo } = fixture();
  const r = nucleo("repin", "--tag", "pin-1");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /already contains pin-1/);
  assert.equal(git("branch", "--list", "nucleo/repin-pin-1"), "");
});

test("verify refuses a tree missing a test a patch names", () => {
  const { checkout, git, nucleo } = fixture();
  git("rm", "-q", "test/fix.test.txt");
  git("commit", "-qm", "drop the test");
  const v = nucleo("verify");
  assert.equal(v.status, 1);
  assert.match(v.stdout, /fix\/shared: test file\(s\) absent: test\/fix\.test\.txt/);
  assert.ok(existsSync(path.join(checkout, "distro", "nucleo.json")));
});

test("repin takes a value only for --tag and refuses anything else", () => {
  const { nucleo } = fixture();
  const r = nucleo("repin", "--tag", "pin-2", "--force");
  assert.equal(r.status, 2);
  assert.match(r.stdout, /unknown argument for repin: --force/);
});
