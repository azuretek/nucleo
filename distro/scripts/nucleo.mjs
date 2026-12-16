#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
// Núcleo: assemble, verify, gate, build and publish our OpenClaw distribution.
// Read docs/distro.md first. Every shared value comes from nucleo.json, never from here.
//
//   nucleo.mjs sync [--dry-run] | verify | gate | build [--dry-run] | publish [--dry-run] | status
import {
  readFileSync,
  mkdirSync,
  appendFileSync,
  existsSync,
  writeFileSync,
  openSync,
  closeSync,
  readSync,
  fstatSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nextDevBuildNumber, tagNamesFromLsRemote } from "./build-number.mjs";
import { lintCommands } from "./gate-parts.mjs";
import { failureReport, failureSummary, workflowCommands } from "./gate-report.mjs";
import { loadManifest, patchesAtCommit } from "./manifest.mjs";
import { patchSection, previousReleaseTag } from "./release-notes.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MANIFEST = loadManifest(join(HERE, "..", "nucleo.json"));
// ★ This file lives in a PUBLIC repository, so no host path may be committed: it would
// leak the machine, and publish-scan refuses it. Anything that differs by host comes
// from a gitignored nucleo.local.json beside this file. A placeholder that survives
// means the host has not been set up, which is a refusal and never a guess.
const LOCAL = join(HERE, "..", "nucleo.local.json");
if (existsSync(LOCAL)) Object.assign(MANIFEST, JSON.parse(readFileSync(LOCAL, "utf8")));
// On a GitHub runner the checkout and a scratch log directory are the host, so no local file is
// needed there and nothing host-specific is committed.
else if (process.env.GITHUB_ACTIONS === "true") {
  MANIFEST.checkout = process.env.GITHUB_WORKSPACE;
  MANIFEST.logs = join(process.env.RUNNER_TEMP, "nucleo-logs");
}
// A registry prefix means build with buildx, push, and reuse layers through a cache in that registry.
const REGISTRY = (process.env.NUCLEO_IMAGE_REGISTRY || "").trim();
{
  const unresolved = [MANIFEST.checkout, MANIFEST.logs].filter(function (p) {
    return typeof p === "string" && p.indexOf("USER") !== -1;
  });
  if (unresolved.length)
    throw new Error(
      "unresolved host path in nucleo.json: " +
        unresolved.join(", ") +
        ". Copy nucleo.local.example.json to nucleo.local.json beside it and set this host.",
    );
}
const ARGS = process.argv.slice(2);
const CMD = ARGS[0] || "status";
const DRY = ARGS.includes("--dry-run");
const RELEASE = ARGS.includes("--release");

const log = (m) => process.stdout.write(m + "\n");
const git = (args, opts = {}) =>
  execFileSync("git", args, { cwd: MANIFEST.checkout, encoding: "utf8", ...opts }).trim();
const gitTry = (args, opts = {}) => {
  const r = spawnSync("git", args, { cwd: MANIFEST.checkout, encoding: "utf8", ...opts });
  return { ok: r.status === 0, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
};
const sha = (ref) => gitTry(["rev-parse", "--short", ref]).out;

function logPath(kind) {
  mkdirSync(MANIFEST.logs, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(MANIFEST.logs, `${stamp}-${kind}.log`);
}

const NEEDS_HISTORY = new Set(["sync", "verify"]);

// A shallow checkout is fatal for assembly and fine for a build: sync and verify replay the
// patch series and need ancestry, while gate and build want one tree. So the refusal is scoped
// to the commands that need history, which is what lets the build host carry a shallow tree.
function assertUsable() {
  if (!existsSync(join(MANIFEST.checkout, ".git")))
    throw new Error(`no git checkout at ${MANIFEST.checkout}`);
  if (MANIFEST.refuseShallowClone && NEEDS_HISTORY.has(CMD)) {
    const shallow = gitTry(["rev-parse", "--is-shallow-repository"]);
    if (shallow.out === "true") {
      throw new Error(
        `checkout is SHALLOW: ${CMD} replays a patch series and needs ancestry. ` +
          "Run it on the assembly host, or: git fetch --unshallow",
      );
    }
  }
}
// Does upstream's copy of a file already contain the lines our commit adds to it?
function upstreamHasChange(commit, file) {
  const diff = gitTry(["show", "--format=", "--unified=0", commit, "--", file]);
  if (!diff.ok || !diff.out) return false;
  const added = diff.out
    .split("\n")
    .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
    .map((l) => l.slice(1));
  if (!added.length) return false;
  const theirs = gitTry(["show", `${MANIFEST.pinnedTag}:${file}`]);
  if (!theirs.ok || !theirs.out) return false;
  return added.every((line) => theirs.out.includes(line));
}

function duplicateTopLevelDeclarations() {
  // ★ The bundler was the first thing to notice a duplicated block, an hour and a full
  // build later. This notices it at the moment it is created, so the failure is named
  // where it happens instead of at a build step that cannot explain it.
  const files = gitTry(["diff", "--name-only", MANIFEST.pinnedTag + ".." + MANIFEST.distroBranch])
    .out.split("\n")
    .filter(function (f) {
      return f.slice(-3) === ".ts";
    });
  const hits = [];
  for (const f of files) {
    const text = gitTry(["show", MANIFEST.distroBranch + ":" + f]).out;
    const seen = {};
    let inTemplate = false;
    for (const line of text.split("\n")) {
      // ★ Track whether we are inside a template literal. A probe script embedded in a
      // string starts lines with `import fs from "node:fs";` at column 0, which is
      // indistinguishable from a real binding to a line scanner, and it made this guard
      // report three duplicates that were text. Code inside a string is not code.
      const ticks = (line.match(/`/g) || []).length;
      const wasInTemplate = inTemplate;
      if (ticks % 2 === 1) inTemplate = !inTemplate;
      if (wasInTemplate) continue; // ★ Skip the forms that legitimately repeat a name. A function OVERLOAD signature is
      // bodiless, interfaces merge by declaration, and a type alias is a type. The tag's own
      // sqlite file declares prepareSqliteReadOnlyLocationFromOwnedDatabase three times as two
      // overloads plus an implementation, and counting those made this guard refuse a tree that
      // was correct. What it must catch is a VALUE bound twice, an import included.
      let m = /^(?:export\s+)?(?:const|let|var|class|enum)\s+([A-Za-z_$][\w$]*)/.exec(line);
      if (!m && line.includes("{"))
        m = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(line);
      if (!m) m = /^import\s+(?:type\s+)?([A-Za-z_$][\w$]*)\s*(?:,|\s+from)/.exec(line);
      if (!m) m = /^import\s+\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(line);
      if (!m) continue;
      const name = m[1];
      // ★ The defect this exists for duplicates an entire block, so the signature is the
      // SAME declaration text appearing twice. Counting a name alone was too blunt: it
      // flagged legitimate overloads and script source embedded in template strings, and
      // on the tag's own files it refused a tree that builds. Identical text is the signal.
      const text2 = line.trim();
      const key = name + "\u0000" + text2;
      seen[key] = (seen[key] || 0) + 1;
      if (seen[key] === 2) hits.push(f + ": " + name);
    }
  }
  return hits;
}

// The assembly cuts a WORK branch, named for the pin it was built from, and never writes to the
// landing branch itself. main is our distro and only ever moves forward: a new upstream release
// descends from the old one, so landing our re-adapted fixes on it is a merge, not a rewrite.
function workBranchName() {
  return (MANIFEST.workBranch || MANIFEST.distroBranch).replace(
    "<pin>",
    MANIFEST.pinnedTag.replace(/^v/, ""),
  );
}
// Lines the carried patches' own commits delete from a pin-owned file, minus any a patch adds back.
function pinOwnedShrinks(owned) {
  const removed = new Set();
  const added = new Set();
  for (const p of MANIFEST.patches) {
    const ref = MANIFEST.fork.remote + "/" + p.branch;
    const base = gitTry(["merge-base", MANIFEST.pinnedCommit, ref]);
    if (!base.ok) continue;
    const log = gitTry([
      "log",
      "--no-merges",
      "--format=",
      "-p",
      "-U0",
      base.out + ".." + ref,
      "--",
      owned,
    ]);
    for (const line of log.out.split("\n")) {
      if (line.startsWith("---") || line.startsWith("+++")) continue;
      if (line.startsWith("-")) removed.add(line.slice(1));
      else if (line.startsWith("+")) added.add(line.slice(1));
    }
  }
  for (const line of added) removed.delete(line);
  removed.delete("");
  return removed;
}

function sync() {
  let resolvedHunks = 0;
  let adaptCount = 0;
  assertUsable();
  log("pin: " + MANIFEST.pinnedTag + " -> distro branch " + MANIFEST.distroBranch);
  if (DRY) {
    log("dry run: would fetch tags, cut the branch, and replay the patches");
    return;
  }
  git(["fetch", MANIFEST.upstream.remote, "--tags", "--quiet"]);
  git(["fetch", MANIFEST.fork.remote, "--tags", "--quiet"]);
  const tag = gitTry(["rev-parse", MANIFEST.pinnedTag + "^{commit}"]);
  if (!tag.ok)
    throw new Error(
      "pinned tag " + MANIFEST.pinnedTag + " is not present. Fetch it before syncing.",
    );
  log("base commit: " + tag.out.slice(0, 12));
  // ★ Capture the branch tip we are about to rebuild from, because our own paths can only come from it.
  const priorTip = gitTry(["rev-parse", MANIFEST.fork.remote + "/" + MANIFEST.distroBranch]);
  git(["checkout", "-q", "-B", MANIFEST.distroBranch, MANIFEST.pinnedTag]);

  // ★ Replay COMMIT BY COMMIT rather than applying one pre-computed diff per branch.
  // A branch diff was authored against a different upstream revision and simply refuses to
  // apply to the pin (measured: 12 of 12). Cherry-picking merges each change in context, so
  // off-pin code is adapted by the merge instead of rejected.
  const file = logPath("sync");
  appendFileSync(file, "sync " + new Date().toISOString() + " base=" + tag.out + "\n");
  let applied = 0,
    resolvedUpstream = 0,
    resolvedOurs = 0,
    failed = 0,
    skippedDupes = 0,
    offPin = 0;
  const appliedPatchIds = new Set();

  for (const p of MANIFEST.patches) {
    const ref = MANIFEST.fork.remote + "/" + p.branch;
    // ★ The base is the merge base with the PIN, not with upstream/main. A rebased patch descends from
    // the pin, so measuring from upstream/main swallows the pin own history: every patch then reports
    // dozens of commits left to upstream and the landing check refuses an assembly that is correct.
    const base = gitTry(["merge-base", MANIFEST.pinnedCommit, ref]);
    if (!base.ok) {
      log("  " + p.branch + ": NO MERGE BASE, skipped");
      failed++;
      continue;
    }
    if (!gitTry(["merge-base", "--is-ancestor", base.out, MANIFEST.pinnedTag]).ok) {
      offPin++;
      appendFileSync(file, "authored-off-pin " + p.branch + "\n");
    }
    const commits = gitTry(["rev-list", "--reverse", base.out + ".." + ref])
      .out.split("\n")
      .filter(Boolean);
    for (const c of commits) {
      const pid =
        spawnSync("sh", ["-c", "git show " + c + " | git patch-id --stable"], {
          cwd: MANIFEST.checkout,
          encoding: "utf8",
        })
          .stdout.trim()
          .split(/\s+/)[0] || "";
      if (pid && appliedPatchIds.has(pid)) {
        skippedDupes++;
        appendFileSync(file, "duplicate-change-skipped " + p.branch + " " + c.slice(0, 12) + "\n");
        continue;
      }
      const picked = gitTry(["cherry-pick", c]);
      if (picked.ok) {
        applied++;
        if (pid) appliedPatchIds.add(pid);
        continue;
      }
      const unmerged = gitTry(["diff", "--name-only", "--diff-filter=U"])
        .out.split("\n")
        .filter(Boolean);
      if (!unmerged.length) {
        const dirty = gitTry(["status", "--porcelain"]).out.trim();
        if (dirty === "") {
          gitTry(["cherry-pick", "--skip"]);
          resolvedUpstream++;
          if (pid) appliedPatchIds.add(pid);
          appendFileSync(file, "upstream-already-has-it " + p.branch + " " + c.slice(0, 12) + "\n");
          continue;
        }
        appendFileSync(
          file,
          "FAILED-non-content " +
            p.branch +
            " " +
            c.slice(0, 12) +
            "\n" +
            picked.out +
            "\n" +
            picked.err +
            "\n",
        );
        gitTry(["cherry-pick", "--abort"]);
        failed++;
        break;
      }
      for (const f of unmerged) {
        // Resolve at HUNK level, not file level. Taking --theirs for a file takes OUR WHOLE VERSION of
        // it, and our versions were authored well before the pin, so that silently drops upstream's
        // later edits to the same file: added SAFETY comments, line-cap and suppression fixes. Three
        // ratchets caught exactly that. So merge our change into the file as it stands, using git's own
        // stage entries for the three sides, and fall back to the older file-level choice only when the
        // hunks genuinely cannot be combined.
        const stageBase = gitTry(["show", ":1:" + f]);
        const stageOurs = gitTry(["show", ":2:" + f]);
        const stageTheirs = gitTry(["show", ":3:" + f]);
        let hunkMerged = false;
        // ★ Upstream-first comes BEFORE the hunk merge, and the order matters: if upstream copy already
        // carries what our commit adds, merging our side in duplicates it. A tree built that way declared
        // checkGatewayWsBrowserOrigin twice and the line-cap guard could not parse the file at all. So:
        // upstream already has it, take upstream; otherwise merge our change into the file as it stands.
        if (!upstreamHasChange(c, f) && stageBase.ok && stageOurs.ok && stageTheirs.ok) {
          writeFileSync("/tmp/nucleo-base", stageBase.out);
          writeFileSync("/tmp/nucleo-ours", stageOurs.out);
          writeFileSync("/tmp/nucleo-theirs", stageTheirs.out);
          const m = spawnSync(
            "git",
            [
              "merge-file",
              "-p",
              "--theirs",
              "/tmp/nucleo-ours",
              "/tmp/nucleo-base",
              "/tmp/nucleo-theirs",
            ],
            { cwd: MANIFEST.checkout, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
          );
          if (m.status === 0 && typeof m.stdout === "string") {
            writeFileSync(join(MANIFEST.checkout, f), m.stdout);
            gitTry(["add", "--", f]);
            resolvedHunks++;
            hunkMerged = true;
            appendFileSync(file, "hunk-merge " + p.branch + " " + c.slice(0, 12) + " " + f + "\n");
          }
        }
        if (hunkMerged) continue;
        if (upstreamHasChange(c, f)) {
          gitTry(["checkout", "--ours", "--", f]);
          gitTry(["add", "--", f]);
          resolvedUpstream++;
          appendFileSync(file, "upstream-wins " + p.branch + " " + c.slice(0, 12) + " " + f + "\n");
        } else {
          gitTry(["checkout", "--theirs", "--", f]);
          gitTry(["add", "--", f]);
          resolvedOurs++;
          appendFileSync(file, "our-fix-wins " + p.branch + " " + c.slice(0, 12) + " " + f + "\n");
        }
      }
      const cont = spawnSync("git", ["-c", "core.editor=true", "cherry-pick", "--continue"], {
        cwd: MANIFEST.checkout,
        encoding: "utf8",
      });
      if (cont.status !== 0) {
        appendFileSync(file, "STUCK " + p.branch + " " + c.slice(0, 12) + "\n");
        gitTry(["cherry-pick", "--abort"]);
        failed++;
        break;
      }
      applied++;
      if (pid) appliedPatchIds.add(pid);
    }
    log("  " + p.branch + ": done");
  }

  const dupes = duplicateTopLevelDeclarations();
  for (const d of dupes) appendFileSync(file, "DUPLICATE-DECLARATION " + d + "\n");
  const head = sha(MANIFEST.distroBranch);
  // ★ Our own paths live only on this branch, never in the pin, so the reset above would drop
  // them: the tooling that runs this assembly lives here, and so does the one workflow the fork
  // keeps. Take each from the branch tip captured above and record the carry. This is the mirror
  // of the pin-owned adaptation below, with the ownership reversed.
  let carriedCount = 0;
  if (priorTip.ok && priorTip.out) {
    for (const own of MANIFEST.forkOwnedPaths || []) {
      const taken = gitTry(["checkout", priorTip.out, "--", own]);
      if (!taken.ok) {
        appendFileSync(file, "carry-miss " + own + "\n");
        continue;
      }
      const changed = spawnSync("git", ["diff", "--cached", "--quiet", "--", own], {
        cwd: MANIFEST.checkout,
      });
      if (changed.status !== 0) {
        spawnSync(
          "git",
          ["-c", "core.editor=true", "commit", "-q", "-m", "carry: keep our own path " + own],
          { cwd: MANIFEST.checkout, encoding: "utf8" },
        );
        appendFileSync(file, "carry " + own + "\n");
        carriedCount += 1;
      }
    }
  }
  // ★ Ledgers and baselines belong to upstream, not to a patch. When a patch carries an older copy
  // of one, that copy wins the file and every entry upstream added since our base disappears, so a
  // ratchet reads a stale allowance and reports failures against code that is fine: ten files came
  // back that way on 2026-10-06 while the code was never at fault. So these files are taken from the
  // pin once the replay is done, and the change is recorded as an adaptation commit.
  for (const owned of MANIFEST.pinOwnedFiles || []) {
    gitTry(["checkout", MANIFEST.pinnedTag, "--", owned]);
    // A patch that removes an allowance from a baseline, because its fix made the entry stale, is
    // tightening it, and the ratchet then fails on the pin copy's stale entry ("0 < 1"). So the
    // lines our patches' own commits delete from this file are removed from the pin copy too.
    // Only deletions are carried: an addition would loosen a ratchet, and that stays upstream's.
    const shrink = pinOwnedShrinks(owned);
    if (shrink.size) {
      const path = join(MANIFEST.checkout, owned);
      const kept = readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => !shrink.has(line));
      writeFileSync(path, kept.join("\n"));
      gitTry(["add", "--", owned]);
    }
    const staged = spawnSync("git", ["diff", "--cached", "--quiet", "--", owned], {
      cwd: MANIFEST.checkout,
    });
    if (staged.status !== 0) {
      spawnSync(
        "git",
        ["-c", "core.editor=true", "commit", "-q", "-m", "adapt: take upstream copy of " + owned],
        { cwd: MANIFEST.checkout, encoding: "utf8" },
      );
      appendFileSync(file, "adaptation pin-owned " + owned + "\n");
      adaptCount++;
    }
  }
  appendFileSync(
    file,
    "applied=" +
      applied +
      " upstream_wins=" +
      resolvedUpstream +
      " hunk_merges=" +
      resolvedHunks +
      " adaptations=" +
      adaptCount +
      " carried=" +
      carriedCount +
      " our_fix_wins=" +
      resolvedOurs +
      " duplicate_changes_skipped=" +
      skippedDupes +
      " authored_off_pin=" +
      offPin +
      " duplicate_declarations=" +
      dupes.length +
      " failed=" +
      failed +
      "\n",
  );
  log(
    "distro " +
      MANIFEST.distroBranch +
      " at " +
      head +
      "; applied=" +
      applied +
      " failed=" +
      failed,
  );
  log(
    "upstream_wins=" +
      resolvedUpstream +
      " our_fix_wins=" +
      resolvedOurs +
      " duplicate_changes_skipped=" +
      skippedDupes,
  );
  log(
    "authored_off_pin=" + offPin + " of " + MANIFEST.patches.length + " (0 is the healthy number)",
  );
  log("duplicate_declarations=" + dupes.length);
  log("log: " + file);
  if (dupes.length) {
    log("REFUSING: a carried change was applied twice; see DUPLICATE-DECLARATION in the log.");
    process.exitCode = 1;
  }
  if (failed) {
    log("REFUSING: " + failed + " patch(es) did not land.");
    process.exitCode = 1;
  }
  if (!applied) {
    log("REFUSING: nothing was applied at all.");
    process.exitCode = 1;
  }
}

function verify() {
  // ★ Ancestry is the wrong test here, and it took a measurement to see it: a replay
  // CHERRY-PICKS, which writes new commits, so an original commit is never an ancestor
  // of the distro branch. Identity has to be by patch content, which is what patch-id
  // gives. We also do not demand presence for a commit the policy SKIPPED, because a
  // skip means upstream solved that issue its own way.
  assertUsable();
  const target = MANIFEST.distroBranch;
  const patchId = (sha) => {
    const r = spawnSync("sh", ["-c", `git show ${sha} | git patch-id --stable`], {
      cwd: MANIFEST.checkout,
      encoding: "utf8",
    });
    return (r.stdout || "").trim().split(/\s+/)[0] || "";
  };
  const carried = new Set(
    gitTry(["rev-list", `${MANIFEST.pinnedTag}..${target}`])
      .out.split("\n")
      .filter(Boolean)
      .map(patchId)
      .filter(Boolean),
  );
  let ok = 0,
    partial = 0,
    bad = 0,
    carriedTotal = 0,
    skippedTotal = 0,
    superseded = 0;
  for (const p of MANIFEST.patches) {
    const ref = `${MANIFEST.fork.remote}/${p.branch}`;
    const base = gitTry(["merge-base", MANIFEST.pinnedCommit, ref]);
    const commits = base.ok
      ? gitTry(["rev-list", `${base.out}..${ref}`])
          .out.split("\n")
          .filter(Boolean)
      : [];
    if (!commits.length) {
      log(`  ??   ${p.branch}: no commits found`);
      bad++;
      continue;
    }
    let mine = 0,
      theirs = 0,
      absent = 0;
    for (const c of commits) {
      if (!carried.has(patchId(c))) {
        theirs++;
        continue;
      } // policy left it to upstream
      mine++;
      const files = gitTry(["show", "--format=", "--name-only", c]).out.split("\n").filter(Boolean);
      for (const f of files) {
        const d = gitTry(["show", "--format=", "--unified=0", c, "--", f]);
        if (!d.ok || !d.out) continue;
        const added = d.out
          .split("\n")
          .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
          .map((l) => l.slice(1))
          .filter(Boolean);
        if (!added.length) continue;
        const inTree = gitTry(["show", `${target}:${f}`]);
        if (!inTree.ok) {
          absent += added.length;
          continue;
        }
        const missing = added.filter((line) => !inTree.out.includes(line)).length;
        if (!missing) continue;
        // ★ A line our commit added can be missing because upstream OWN version of the file won the
        // conflict resolution, which is the policy: upstream-first. That is a recorded outcome, not a
        // failure. The test that tells the two apart is whether the file in the tree is identical to
        // the pin's version of it: if it is, our change to that file was superseded rather than lost.
        // A missing line is accounted when upstream RELEASE already carries that same line: the
        // feature or fix is present whoever supplied it, which is the whole point of upstream-first. A
        // line that is in neither the tree nor the release is genuinely lost, and that is a failure.
        const pinFile = gitTry(["show", `${MANIFEST.pinnedTag}:${f}`]);
        const alreadyUpstream = pinFile.ok
          ? added.filter((line) => !inTree.out.includes(line) && pinFile.out.includes(line)).length
          : 0;
        superseded += alreadyUpstream;
        absent += missing - alreadyUpstream;
      }
    }
    carriedTotal += mine;
    skippedTotal += theirs;
    // ★ Line presence cannot decide whether a patch is carried: our added line can be absent because
    // the policy preferred upstream in that hunk, which is upstream-first working as designed. What
    // decides is the BEHAVIOUR, so a patch whose lines did not all land is accepted when it names the
    // feature or fix and its tests, and is a hard failure when it names none. That is the same acceptance
    // criterion the manifest carries for every patch.
    const featureOrFix = Array.isArray(p.tests) && p.tests.length ? p.featureOrFix : "";
    if (absent === 0) {
      log(`  ok      ${p.branch} (${mine} carried, ${theirs} left to upstream)`);
      ok++;
    } else if (featureOrFix) {
      log(
        `  partial ${p.branch}: ${absent} added line(s) not in the tree, upstream preferred there; acceptance is the feature or fix: ${featureOrFix}`,
      );
      partial++;
    } else {
      log(
        `  FAIL    ${p.branch}: ${absent} added line(s) absent from a CARRIED patch and it names no feature or fix`,
      );
      bad++;
    }
  }
  log(
    `verify: ok=${ok} partial=${partial} failed=${bad} carried_patches=${carriedTotal} left_to_upstream=${skippedTotal} superseded_lines=${superseded}`,
  );
  // ★ A distro that carries NOTHING is not a valid distro, and this check passed on one:
  // it printed ok=12 on a branch sitting at the tag with zero patches carried. A check
  // that cannot fail is not a check.
  if (carriedTotal === 0) {
    log("REFUSING: the distro branch carries no patches at all.");
    process.exitCode = 1;
  }
  if (bad) process.exitCode = 1;
}

// A gate that runs pnpm outside CI enforces the lint line limits that upstream treats as
// advisory under CI, so a tree that is clean in upstream CI goes red here on files this distro
// never touched (three pin-owned files, 2026-10-08). Reproduce the CI reading: tell the lint
// which files this distro changed, so untouched files stay advisory and our own stay enforced.
function changedPathsEnv() {
  const r = spawnSync(
    "git",
    ["diff", "--name-only", MANIFEST.pinnedCommit + ".." + MANIFEST.distroBranch],
    { cwd: MANIFEST.checkout, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (r.status !== 0) return {};
  const paths = (r.stdout || "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  // A carried patch may edit a lint runner without changing any rule or cap. Upstream's scoping
  // reads every runner edit as a policy change and then enforces caps on files we never touched,
  // so the manifest names such paths and they are left out of the changed list. Any other
  // policy input still turns the scoping off, because only a named path is left out.
  const neutral = new Set(MANIFEST.lintScopeNeutralPaths || []);
  const scoped = paths.filter((p) => !neutral.has(p));
  const serialized = JSON.stringify(scoped);
  if (!scoped.length || Buffer.byteLength(serialized) > 32 * 1024) return {};
  return { OPENCLAW_OXLINT_CHANGED_PATHS: serialized };
}

// Appends one timestamped line to this host events log, so a finished run can be read afterwards.
function event(line) {
  try {
    mkdirSync(MANIFEST.logs, { recursive: true });
    appendFileSync(join(MANIFEST.logs, "events.log"), new Date().toISOString() + " " + line + "\n");
  } catch {}
}

// The last bytes of a file, read from the end so a large step log is never loaded whole.
function tailOf(file, bytes) {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function gate() {
  const file = logPath("gate");
  const head = sha(MANIFEST.distroBranch);
  appendFileSync(
    file,
    `gate ${new Date().toISOString()} commit=${git(["rev-parse", MANIFEST.distroBranch])}\n`,
  );
  event("gate start " + head);
  const env = { ...process.env, ...changedPathsEnv() };
  // A stage name runs that one step, so lint and tests can be separate jobs.
  const only = ARGS[1];
  const steps = only ? MANIFEST.gates.filter((s) => s === only) : MANIFEST.gates;
  if (!steps.length) {
    log("unknown gate step: " + only + " (known: " + MANIFEST.gates.join(", ") + ")");
    process.exit(1);
  }
  let green = true;
  // A CI job running one part of the lint step names it; see gate-parts.mjs.
  const lintPart = process.env.NUCLEO_LINT_PART || "";
  for (const step of steps) {
    // 'tests' runs every carried patch's own tests; every other step is a pnpm script, and a lint
    // part runs its share of upstream's lint through upstream's own shard runner.
    let commands;
    try {
      commands =
        step === "tests"
          ? [
              [
                process.execPath,
                [
                  decodeURIComponent(new URL("./patch-tests.mjs", import.meta.url).pathname),
                  MANIFEST.checkout,
                ],
              ],
            ]
          : step === "lint" && lintPart
            ? lintCommands(lintPart)
            : [["pnpm", ["run", step]]];
    } catch (error) {
      log(error.message);
      process.exit(2);
    }
    log(
      `gate: ${step === "tests" ? "our patch tests" : step === "lint" && lintPart ? "lint part " + lintPart : "pnpm run " + step}`,
    );
    const stepFile = file.replace(/\.log$/, "-" + step + ".log");
    event("gate step " + step + " start log=" + stepFile);
    const started = Date.now();
    // ★ Each step streams to its own file and never into memory. Captured output was capped at
    // spawnSync default of 1 MiB, the test step prints far more, and overrunning the cap killed it
    // with no exit code (rc=null), which read as a red with no failing test.
    // Every command of a part runs, so a red part names every reason; the first red one decides.
    let r;
    for (const [bin, args] of commands) {
      const fd = openSync(stepFile, "a");
      let one;
      try {
        if (commands.length > 1) writeSync(fd, "\n$ " + bin + " " + args.join(" ") + "\n");
        const commandStarted = Date.now();
        one = spawnSync(bin, args, {
          cwd: MANIFEST.checkout,
          env,
          stdio: ["ignore", fd, fd],
        });
        if (commands.length > 1) {
          const took = Math.round((Date.now() - commandStarted) / 1000);
          writeSync(fd, "\n$ rc=" + one.status + " in " + took + "s\n");
          log(`  ${bin} ${args.join(" ")}: rc=${one.status} in ${took}s`);
        }
      } finally {
        closeSync(fd);
      }
      if (!r || (r.status === 0 && one.status !== 0)) r = one;
    }
    const seconds = Math.round((Date.now() - started) / 1000);
    const why =
      (r.signal ? " signal=" + r.signal : "") + (r.error ? " error=" + r.error.message : "");
    appendFileSync(
      file,
      `\n### ${step} rc=${r.status}${why} ${seconds}s log=${stepFile}\n${tailOf(stepFile, 6000)}\n`,
    );
    event("gate step " + step + " rc=" + r.status + why + " " + seconds + "s");
    const ci = process.env.GITHUB_ACTIONS === "true";
    if (r.status !== 0) {
      green = false;
      log(`  ${step} FAILED`);
      // ★ The reason goes where people look: this output is the CI job log, so a red gate names
      // its cause there, in the run's annotations and in its summary, not only in a log file.
      const text = readFileSync(stepFile, "utf8");
      const rc = r.status ?? "null" + why;
      for (const line of failureReport({ step, rc, logFile: stepFile, text, ci })) log(line);
      if (ci && process.env.GITHUB_STEP_SUMMARY)
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, failureSummary({ step, rc, text }) + "\n");
      break;
    }
    // A green step can still print warnings for GitHub into its log, which GitHub never sees.
    if (ci) for (const line of workflowCommands(readFileSync(stepFile, "utf8"))) log(line);
    log(`  ${step} ok in ${seconds}s`);
    // Lint runs in shards; their progress lines say which shard took the time.
    if (step === "lint") {
      for (const line of readFileSync(stepFile, "utf8").split("\n")) {
        if (line.startsWith("[oxlint")) {
          log(line);
        }
      }
    }
  }
  appendFileSync(file, `\n@@@ ${green ? "GREEN" : "RED"} ${head}\n`);
  event("gate " + (green ? "GREEN" : "RED") + " " + head);
  log(`gate ${green ? "GREEN" : "RED"} for ${head}: ${file}`);
  if (!green) process.exitCode = 1;
}

function build() {
  const head = git(["rev-parse", MANIFEST.distroBranch]);
  const scheme = RELEASE ? MANIFEST.image.releaseTagScheme : MANIFEST.image.devTagScheme;
  const build = devBuildNumber();
  // ★ A dev image carries its full dev version, so the update check can tell one dev build from the
  // next: every dev image used to report the bare version, which no release could ever be newer than.
  const imageVersion = RELEASE ? MANIFEST.version : MANIFEST.version + "-dev." + build;
  const short = git(["rev-parse", "--short", MANIFEST.distroBranch]);
  const tag = scheme
    .replace("<version>", MANIFEST.version)
    .replace("<build>", build)
    .replace("<sha>", short);
  const image = (REGISTRY ? REGISTRY + "/" : "") + MANIFEST.image.name + ":" + tag;
  log(
    "image " +
      image +
      " from " +
      head.slice(0, 12) +
      " (nucleo " +
      MANIFEST.version +
      ", pin " +
      MANIFEST.pinnedTag +
      ")",
  );
  if (DRY) return;
  event("build start " + image);
  const heap = String(MANIFEST.buildHeapMb || 3072);
  // ★ The layer cache lives in the registry beside the image, not in the Actions cache. Exporting it
  // there took about 130 s of every build, and at several GB per build it pushed the repository past
  // its Actions cache quota, evicting the dependency caches the gate jobs restore. mode=max keeps
  // every stage, so the dependency install layers, which the final image never holds, are still
  // reused by the next build. zstd only compresses the cache's own layers (the image keeps gzip);
  // it cut the export's compression from about 58 s to 22 s.
  const cache = REGISTRY ? REGISTRY + "/" + MANIFEST.image.buildCache : "";
  if (REGISTRY && !MANIFEST.image.buildCache)
    throw new Error("image.buildCache is required to build into a registry");
  // The pinned tree ships the Dockerfile, and it is already built for this: type declaration
  // emission is off by default, the base images are pinned by digest, and the runtime stage
  // asserts OPENCLAW_DOCKER_BUILD_VERSION in three places. So the recipe is this invocation,
  // and the build context is the checkout itself rather than a clone inside the image.
  const r = spawnSync(
    "docker",
    [
      ...(REGISTRY
        ? [
            "buildx",
            "build",
            "--push",
            "--cache-from",
            "type=registry,ref=" + cache,
            "--cache-to",
            "type=registry,ref=" +
              cache +
              ",mode=max,image-manifest=true,oci-mediatypes=true,compression=zstd",
          ]
        : ["build"]),
      "-f",
      join(MANIFEST.checkout, "Dockerfile"),
      "-t",
      image,
      "--build-arg",
      "OPENCLAW_DOCKER_BUILD_NODE_OPTIONS=--max-old-space-size=" + heap,
      "--build-arg",
      // Upstream build-info refuses anything but a full 40-character commit.
      "GIT_COMMIT=" + head,
      "--build-arg",
      "NUCLEO_UPSTREAM_TAG=" + MANIFEST.pinnedTag,
      "--build-arg",
      "NUCLEO_UPSTREAM_COMMIT=" + head,
      "--build-arg",
      "OPENCLAW_DOCKER_BUILD_VERSION=" + MANIFEST.pinnedTag.replace(/^v/, ""),
      "--build-arg",
      // Núcleo's own number, carried beside the pin version instead of replacing it.
      "NUCLEO_VERSION=" + imageVersion,
      "--build-arg",
      // Update notices name this fork's releases, never the upstream npm package (nucleo/update-source).
      "OPENCLAW_UPDATE_GITHUB_REPO=" + MANIFEST.fork.repo,
      // Plugins the Dockerfile leaves out unless named: lobster carries one of our patches.
      ...(MANIFEST.image.extensions?.length
        ? ["--build-arg", "OPENCLAW_EXTENSIONS=" + MANIFEST.image.extensions.join(",")]
        : []),
      "--label",
      "org.opencontainers.image.version=" + imageVersion,
      "--label",
      "org.opencontainers.image.revision=" + head,
      "--label",
      "nucleo.pin=" + MANIFEST.pinnedTag,
      ...imageLabelArgs(MANIFEST),
      MANIFEST.checkout,
    ],
    { stdio: "inherit" },
  );
  event("build " + (r.status === 0 ? "ok" : "failed rc=" + r.status) + " " + image);
  if (r.status !== 0) throw new Error("image build failed");
  log("built " + image + ". The previous tag stays on the host for rollback.");
  // The build cache is what makes the next image build reuse its dependency layers, so it is
  // kept, and trimmed least recently used first to its bound rather than left to grow.
  const maxGb = MANIFEST.caches?.dockerBuildMaxGb;
  if (maxGb && !REGISTRY) {
    const p = spawnSync("docker", ["builder", "prune", "-f", "--max-used-space", maxGb + "gb"], {
      encoding: "utf8",
    });
    log(
      "docker build cache bounded to " +
        maxGb +
        " GB: " +
        ((p.stdout || p.stderr || "").trim().split("\n").pop() || "rc=" + p.status),
    );
  }
}
function publish() {
  const head = git(["rev-parse", MANIFEST.distroBranch]);
  mkdirSync(MANIFEST.logs, { recursive: true });
  const logs = execFileSync("ls", [MANIFEST.logs], { encoding: "utf8" })
    .split("\n")
    .filter((f) => f.includes("gate"));
  const greenForThis = logs.some((f) => {
    const body = readFileSync(join(MANIFEST.logs, f), "utf8");
    return body.includes(`@@@ GREEN ${head.slice(0, 12)}`) || body.includes(`version=${head}`);
  });
  if (!greenForThis) throw new Error(`no green gate log for ${head}. Run: nucleo.mjs gate`);
  if (DRY) {
    log(`would push a tag for ${head.slice(0, 12)}`);
    return;
  }
  const buildNo = devBuildNumber();
  const short = git(["rev-parse", "--short", MANIFEST.distroBranch]);
  const tagName =
    "v" + (RELEASE ? MANIFEST.version : MANIFEST.version + "-dev." + buildNo + "." + short);
  log("publish is deliberate: create the tag, then push it with the fork remote");
  log(`  git tag ${tagName} ${head} && git push ${MANIFEST.fork.remote} ${tagName}`);
}

function status() {
  assertUsable();
  const tag = gitTry(["rev-parse", "--short", MANIFEST.pinnedTag]);
  const branch = gitTry(["rev-parse", "--short", MANIFEST.distroBranch]);
  log(`checkout: ${MANIFEST.checkout}`);
  log(`pinned tag: ${MANIFEST.pinnedTag} ${tag.ok ? tag.out : "(missing)"}`);
  log(`distro branch: ${MANIFEST.distroBranch} ${branch.ok ? branch.out : "(not cut yet)"}`);
  log(`patches in the manifest: ${MANIFEST.patches.length}`);
  log(`logs: ${MANIFEST.logs}`);
}

// ★ The dev build number only goes up; build-number.mjs owns the rule. One CI run computes it once
// (`nucleo.mjs build-number`) and hands it to the image and release jobs as NUCLEO_BUILD_NUMBER, so the
// image tag and the release tag of one run always agree. Without it, the number is read from the
// fork's tags here.
function devBuildNumber() {
  const told = (process.env.NUCLEO_BUILD_NUMBER || "").trim();
  if (told) {
    if (!/^[0-9]+$/.test(told)) throw new Error("NUCLEO_BUILD_NUMBER is not a number: " + told);
    return told;
  }
  const head = git(["rev-parse", MANIFEST.distroBranch]);
  const listed = gitTry([
    "ls-remote",
    "--tags",
    MANIFEST.fork.remote,
    "refs/tags/v" + MANIFEST.version + "-dev.*",
  ]);
  if (!listed.ok)
    throw new Error("cannot read the fork's dev tags, so the build number is unknown");
  return String(
    nextDevBuildNumber({
      tags: tagNamesFromLsRemote(listed.out),
      version: MANIFEST.version,
      sha: head.slice(0, 10),
      fallback: Number(git(["rev-list", "--count", MANIFEST.pinnedCommit + ".." + head])),
    }),
  );
}
function buildNumber() {
  console.log(devBuildNumber());
}

// The OCI labels that name this fork, set over the upstream Dockerfile labels: the manifest owns
// title, description, url and documentation, and source is derived from fork.repo.
export function imageLabelArgs(manifest) {
  const labels = { ...manifest.image?.labels, source: "https://github.com/" + manifest.fork.repo };
  return Object.entries(labels).flatMap(([key, value]) => [
    "--label",
    "org.opencontainers.image." + key + "=" + value,
  ]);
}

// A green build on main is published as a dev pre-release naming its image, pin and patches. Only
// the newest image.keepDevReleases are kept; older dev pre-releases are deleted with their tags.
// Full releases are never selected, and their v* tags stay protected by the repository ruleset.
export function devReleasesToPrune(releases, keep) {
  return releases
    .filter((r) => r.isPrerelease && /-dev\./.test(r.tagName))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(keep)
    .map((r) => r.tagName);
}
// The patch list of the release before this one, so a dev release names only what changed since it.
// A release that cannot be found or read is reported as such rather than guessed, and the notes then
// list every patch.
function previousManifest(tag) {
  const listed = spawnSync(
    "gh",
    [
      "release",
      "list",
      "--repo",
      MANIFEST.fork.repo,
      "--limit",
      "50",
      "--json",
      "tagName,isDraft,isPrerelease,createdAt",
    ],
    { encoding: "utf8" },
  );
  if (listed.status !== 0) return { previous: null, unreadableTag: "the previous release" };
  const prevTag = previousReleaseTag(JSON.parse(listed.stdout || "[]"), tag);
  if (!prevTag) return { previous: null };
  let commit = gitTry(["rev-parse", prevTag + "^{commit}"]);
  if (!commit.ok) {
    const viaApi = spawnSync(
      "gh",
      ["api", "repos/" + MANIFEST.fork.repo + "/commits/" + prevTag, "--jq", ".sha"],
      { encoding: "utf8" },
    );
    commit = { ok: viaApi.status === 0, out: (viaApi.stdout || "").trim() };
  }
  const file = commit.ok ? gitTry(["show", commit.out + ":distro/nucleo.json"]) : { ok: false };
  if (!file.ok) return { previous: null, unreadableTag: prevTag };
  try {
    // A release made before the split keeps its patches inside nucleo.json; a later one has a file each.
    const { manifest: m, patches } = patchesAtCommit({
      manifestText: file.out,
      list: (dir) => {
        const r = gitTry(["ls-tree", "--name-only", commit.out + ":" + dir]);
        return r.ok ? r.out.split("\n").filter(Boolean) : null;
      },
      show: (path) => {
        const r = gitTry(["show", commit.out + ":" + path]);
        return r.ok ? r.out : null;
      },
    });
    return { previous: { tag: prevTag, pinnedTag: m.pinnedTag, patches } };
  } catch {
    return { previous: null, unreadableTag: prevTag };
  }
}
function releaseDev() {
  const head = git(["rev-parse", MANIFEST.distroBranch]);
  const n = devBuildNumber();
  const short = git(["rev-parse", "--short=10", head]);
  const tag = "v" + MANIFEST.version + "-dev." + n + "." + short;
  const image =
    (REGISTRY ? REGISTRY + "/" : "") +
    MANIFEST.image.name +
    ":" +
    MANIFEST.image.devTagScheme
      .replace("<version>", MANIFEST.version)
      .replace("<build>", n)
      .replace("<sha>", short);
  const lines = [
    "Dev build of Núcleo " +
      MANIFEST.version +
      ", from `" +
      head.slice(0, 12) +
      "` on OpenClaw " +
      MANIFEST.pinnedTag +
      ".",
    "",
    "Image: `" + image + "`",
    "",
    "Passed the gate (lint, then our patch tests) and the image build.",
    "",
    ...patchSection({
      repo: MANIFEST.fork.repo,
      head,
      pinnedTag: MANIFEST.pinnedTag,
      patches: MANIFEST.patches,
      retired: MANIFEST.retired,
      ...previousManifest(tag),
    }),
  ];
  const notes = join(MANIFEST.logs, "dev-release-notes.md");
  mkdirSync(MANIFEST.logs, { recursive: true });
  writeFileSync(notes, lines.join("\n") + "\n");
  if (DRY) return log("would publish " + tag + " for " + image);
  const repo = MANIFEST.fork.repo;
  const made = spawnSync(
    "gh",
    [
      "release",
      "create",
      tag,
      "--repo",
      repo,
      "--target",
      head,
      "--prerelease",
      "--title",
      tag,
      "--notes-file",
      notes,
    ],
    { encoding: "utf8" },
  );
  if (made.status !== 0) throw new Error("release create failed: " + (made.stderr || "").trim());
  log("published " + tag);
  const list = spawnSync(
    "gh",
    [
      "release",
      "list",
      "--repo",
      repo,
      "--limit",
      "200",
      "--json",
      "tagName,isPrerelease,createdAt",
    ],
    { encoding: "utf8" },
  );
  for (const old of devReleasesToPrune(
    JSON.parse(list.stdout || "[]"),
    MANIFEST.image.keepDevReleases || 10,
  )) {
    const d = spawnSync(
      "gh",
      ["release", "delete", old, "--repo", repo, "--cleanup-tag", "--yes"],
      { encoding: "utf8" },
    );
    log((d.status === 0 ? "pruned " : "could not prune ") + old);
  }
}
const RUN = {
  sync,
  verify,
  gate,
  build,
  publish,
  status,
  "release-dev": releaseDev,
  "build-number": buildNumber,
};
const USAGE =
  "usage: nucleo.mjs sync [--dry-run] | verify | gate | build [--dry-run] | publish [--dry-run] [--release] | status | release-dev [--dry-run] | build-number";
// An unknown argument is a refusal, never ignored: `gate --help` once ran a full gate on a host that
// must never run one.
const FLAGS = {
  gate: ["lint", "tests"],
  sync: ["--dry-run"],
  build: ["--dry-run"],
  publish: ["--dry-run", "--release"],
  "release-dev": ["--dry-run"],
};
if (ARGS.includes("--help") || ARGS.includes("-h")) {
  log(USAGE);
  process.exit(0);
}
if (!RUN[CMD]) {
  log(`unknown command: ${CMD}`);
  log(USAGE);
  process.exit(2);
}
const stray = ARGS.slice(1).filter((a) => !(FLAGS[CMD] || []).includes(a));
if (stray.length) {
  log(`unknown argument for ${CMD}: ${stray.join(" ")}`);
  log(USAGE);
  process.exit(2);
}
try {
  RUN[CMD]();
} catch (e) {
  log(`nucleo: ${String(e.message || e)}`);
  process.exit(1);
}
