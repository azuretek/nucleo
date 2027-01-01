#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
// Núcleo: assemble, verify, gate, build and publish our OpenClaw distribution.
// Read docs/distro.md first. Every shared value comes from nucleo.json, never from here.
//
//   nucleo.mjs repin [--tag <tag>] [--dry-run] | verify | gate | build [--dry-run] | publish [--dry-run] | status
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
import { lintCommands, wholeLintCommands } from "./gate-parts.mjs";
import { failureReport, failureSummary, workflowCommands } from "./gate-report.mjs";
import { checkImage } from "./image-extensions.mjs";
import { loadManifest, patchesAtCommit, repinBranchName } from "./manifest.mjs";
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

const NEEDS_HISTORY = new Set(["repin", "verify"]);

// A shallow checkout is fatal for a re-pin and fine for a build: repin merges an upstream release and
// verify reads ancestry back to the pin, while gate and build want one tree. So the refusal is scoped
// to the commands that need history, which is what lets the build host carry a shallow tree.
function assertUsable() {
  if (!existsSync(join(MANIFEST.checkout, ".git")))
    throw new Error(`no git checkout at ${MANIFEST.checkout}`);
  if (MANIFEST.refuseShallowClone && NEEDS_HISTORY.has(CMD)) {
    const shallow = gitTry(["rev-parse", "--is-shallow-repository"]);
    if (shallow.out === "true") {
      throw new Error(
        `checkout is SHALLOW: ${CMD} merges an upstream release and needs ancestry. ` +
          "Run it on the assembly host, or: git fetch --unshallow",
      );
    }
  }
}
function duplicateTopLevelDeclarations(ref) {
  // ★ The bundler was the first thing to notice a duplicated block, an hour and a full
  // build later. This notices it at the moment it is created, so the failure is named
  // where it happens instead of at a build step that cannot explain it.
  const files = gitTry(["diff", "--name-only", MANIFEST.pinnedCommit + ".." + ref])
    .out.split("\n")
    .filter(function (f) {
      return f.slice(-3) === ".ts";
    });
  const hits = [];
  for (const f of files) {
    const text = gitTry(["show", ref + ":" + f]).out;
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

// ★ A re-pin MERGES the new upstream release into main, on its own branch, and lands as a pull request
// like every other change. main is the one source of truth: the fork has several maintainers, every one
// of them changes it by a pull request to main, and the per-patch branches the commit replay needed were
// the part nobody could keep in step. Measured 2026-12-21: a replay of the 34 carried patches landed 5,
// because 9 branches had been deleted, renamed or never pushed and the other 20, cut from the 12.12
// re-pin merge, dragged upstream's 9.x release commits in behind them (azuretek/nucleo#255).
// The merge resolves what it can. A conflict is left in progress for a maintainer, who resolves it
// upstream-first and retires a patch upstream has absorbed in the same pull request.
function argValue(name) {
  const i = ARGS.indexOf(name);
  return i >= 0 ? ARGS[i + 1] : undefined;
}

// The pin lives in the manifest inside the checkout, so the re-pin branch carries its own pin change.
function writePin(tag, commit) {
  const path = join(MANIFEST.checkout, "distro", "nucleo.json");
  if (!existsSync(path)) throw new Error("no manifest at " + path);
  let text = readFileSync(path, "utf8");
  for (const [key, value] of [
    ["pinnedTag", tag],
    ["pinnedCommit", commit],
  ]) {
    const re = new RegExp('("' + key + '":\\s*)"[^"]*"');
    if ((text.match(new RegExp(re.source, "g")) || []).length !== 1)
      throw new Error("expected exactly one " + key + " in " + path);
    text = text.replace(re, "$1" + JSON.stringify(value));
  }
  writeFileSync(path, text);
  return path;
}

// ★ A re-pin merges against the OLD PIN, never the base git would pick. Upstream tags each release on its
// own release branch, so one pin is not an ancestor of the next: git's own base is the fork point on
// upstream main, and every release-only commit on the old pin then reads as a change of ours. Measured
// 2026-12-30, re-pinning v2026.12.12 onto v2026.12.23: 1,904 conflicts, 1,589 of them in files main
// leaves exactly at the old tag. What main carries is pin..main, so a merge with the pin as its base
// yields the new release plus that diff, takes the release wherever main has no change of its own, and
// stops only where a carried change meets an upstream one (295 files for v2026.12.24, every one carried).
// git merge cannot be given a base, so merge-tree computes the merge and this function lays it out as an
// ordinary merge: a clean one is committed with both parents, and a conflicted one is left in progress
// with its index stages and MERGE_HEAD, which git commit and git merge --abort both understand.
function mergeOntoPin(base, tagCommit, message, file) {
  const r = spawnSync(
    "git",
    ["merge-tree", "--write-tree", "-z", "--merge-base=" + base, "HEAD", tagCommit],
    { cwd: MANIFEST.checkout, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 },
  );
  if (r.status !== 0 && r.status !== 1)
    throw new Error("git merge-tree failed: " + ((r.stderr || "").trim() || "exit " + r.status));
  const fields = r.stdout.split("\0");
  const tree = fields[0];
  let i = 1;
  const stages = [];
  if (r.status === 1) for (; i < fields.length && fields[i] !== ""; i++) stages.push(fields[i]);
  // Informational messages, each: <count>, that many paths, a conflict type, the message.
  for (i += 1; i < fields.length && fields[i] !== "";) {
    const count = Number(fields[i]);
    const paths = fields.slice(i + 1, i + 1 + count);
    const type = fields[i + 1 + count];
    const text = (fields[i + 2 + count] || "").trim();
    i += count + 3;
    if (type !== "Auto-merging")
      appendFileSync(file, "note " + paths.join(" ") + ": " + text + "\n");
  }
  if (r.status === 0) {
    const commit = git(["commit-tree", tree, "-p", "HEAD", "-p", tagCommit, "-m", message]);
    git(["merge", "-q", "--ff-only", commit]);
    return true;
  }
  git(["read-tree", "-m", "-u", "HEAD", tree]);
  const zero = "0".repeat(git(["rev-parse", "HEAD"]).length);
  const conflicted = [...new Set(stages.map((s) => s.slice(s.indexOf("\t") + 1)))];
  const info = conflicted.map((p) => "0 " + zero + "\t" + p).concat(stages);
  execFileSync("git", ["update-index", "-z", "--index-info"], {
    cwd: MANIFEST.checkout,
    input: info.join("\0") + "\0",
  });
  for (const [name, text] of [
    ["MERGE_HEAD", tagCommit],
    ["MERGE_MSG", message],
    ["MERGE_MODE", "no-ff"],
  ]) {
    const at = git(["rev-parse", "--path-format=absolute", "--git-path", name]);
    writeFileSync(at, text + "\n");
  }
  return false;
}

function repin() {
  assertUsable();
  const tag = argValue("--tag") || MANIFEST.pinnedTag;
  const branch = repinBranchName(tag);
  const main = MANIFEST.fork.remote + "/" + MANIFEST.distroBranch;
  log("re-pin: merge upstream " + tag + " into " + main + " on " + branch);
  if (DRY) {
    log(
      "dry run: would fetch " +
        tag +
        ", cut " +
        branch +
        " from " +
        main +
        " and merge the tag against the pin " +
        MANIFEST.pinnedTag,
    );
    return;
  }
  git(["fetch", "--quiet", MANIFEST.fork.remote, MANIFEST.distroBranch]);
  git(["fetch", "--quiet", "--no-tags", MANIFEST.upstream.remote, "tag", tag]);
  const tagCommit = gitTry(["rev-parse", tag + "^{commit}"]);
  if (!tagCommit.ok) throw new Error("upstream tag " + tag + " is not present after fetching it");
  if (gitTry(["merge-base", "--is-ancestor", tagCommit.out, main]).ok) {
    log(
      main + " already contains " + tag + " (" + tagCommit.out.slice(0, 12) + "): nothing to merge",
    );
    return;
  }
  if (gitTry(["status", "--porcelain", "--untracked-files=no"]).out)
    throw new Error("the checkout has uncommitted changes, and a re-pin needs a clean tree");
  const base = MANIFEST.pinnedCommit;
  if (!base || !gitTry(["merge-base", "--is-ancestor", base, main]).ok)
    throw new Error(
      "the pin " +
        MANIFEST.pinnedTag +
        " " +
        base +
        " is not in " +
        main +
        ", so it cannot be the merge base",
    );
  git(["checkout", "-q", "-B", branch, main]);
  const file = logPath("repin");
  appendFileSync(
    file,
    "repin " +
      new Date().toISOString() +
      " " +
      tag +
      " onto " +
      sha(main) +
      " base " +
      MANIFEST.pinnedTag +
      " " +
      sha(base) +
      "\n",
  );
  const merged = mergeOntoPin(
    base,
    tagCommit.out,
    "chore(distro): merge upstream " + tag + " into main",
    file,
  );
  if (!merged) {
    const conflicted = gitTry(["diff", "--name-only", "--diff-filter=U"])
      .out.split("\n")
      .filter(Boolean);
    for (const f of conflicted) appendFileSync(file, "conflict " + f + "\n");
    log(conflicted.length + " file(s) conflict; the merge is left in progress on " + branch + ":");
    for (const f of conflicted) log("  " + f);
    log(
      "Resolve each one upstream-first: where upstream already solves what a patch fixes, take upstream and " +
        "retire that patch's file in distro/patches. Then commit, set pinnedTag and pinnedCommit in " +
        "distro/nucleo.json to " +
        tag +
        " " +
        tagCommit.out +
        ", run nucleo.mjs verify, push " +
        branch +
        " and open a pull request.",
    );
    log("log: " + file);
    process.exitCode = 3;
    return;
  }
  if (tag !== MANIFEST.pinnedTag || tagCommit.out !== MANIFEST.pinnedCommit) {
    const path = writePin(tag, tagCommit.out);
    git(["add", "--", path]);
    git(["commit", "-q", "-m", "chore(distro): pin " + tag]);
  }
  appendFileSync(file, "merged " + sha("HEAD") + "\n");
  log("merged " + tag + " cleanly: " + branch + " at " + sha("HEAD") + "; next: nucleo.mjs verify");
  log("log: " + file);
}

// ★ verify checks the tree a re-pin pull request would merge, before anything is pushed. Behaviour,
// not the diff, decides whether a patch landed: the gate runs each patch's own tests, so this checks
// what has to hold for those tests to mean anything. The branch contains the pin and carries something
// beyond it, no merge is left half done, every test a patch names exists, and no declaration was
// duplicated, which is what a hand-resolved conflict can leave behind.
function verify() {
  assertUsable();
  const head = git(["rev-parse", "HEAD"]);
  const failures = [];
  if (!gitTry(["merge-base", "--is-ancestor", MANIFEST.pinnedCommit, head]).ok)
    failures.push(
      "HEAD does not contain the pin " + MANIFEST.pinnedTag + " " + MANIFEST.pinnedCommit,
    );
  const carried = Number(
    gitTry(["rev-list", "--count", MANIFEST.pinnedCommit + ".." + head]).out || 0,
  );
  // ★ A distro that carries NOTHING is not a valid distro, and an earlier check passed on one.
  if (!carried) failures.push("HEAD carries nothing beyond the pin");
  if (gitTry(["rev-parse", "-q", "--verify", "MERGE_HEAD"]).ok)
    failures.push("a merge is still in progress");
  let present = 0;
  for (const p of MANIFEST.patches) {
    const missing = (p.tests || []).filter((t) => !gitTry(["cat-file", "-e", head + ":" + t]).ok);
    if (missing.length) failures.push(p.branch + ": test file(s) absent: " + missing.join(", "));
    else present++;
  }
  for (const d of duplicateTopLevelDeclarations(head)) failures.push("duplicate declaration " + d);
  for (const f of failures) log("  FAIL " + f);
  log(
    "verify: " +
      sha(head) +
      " carries " +
      carried +
      " commit(s) beyond " +
      MANIFEST.pinnedTag +
      "; patches with every test present=" +
      present +
      "/" +
      MANIFEST.patches.length +
      " failures=" +
      failures.length,
  );
  if (failures.length) process.exitCode = 1;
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
    // 'tests' runs every carried patch's own tests; 'lint' runs upstream's lint and its test
    // type-check, and a lint part runs its share of them through upstream's own shard runners;
    // any other step is a pnpm script.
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
          : step === "lint"
            ? lintPart
              ? lintCommands(lintPart)
              : wholeLintCommands()
            : [["pnpm", ["run", step]]];
    } catch (error) {
      log(error.message);
      process.exit(2);
    }
    log(
      `gate: ${step === "tests" ? "our patch tests" : step === "lint" ? (lintPart ? "lint part " + lintPart : "lint and test types") : "pnpm run " + step}`,
    );
    const stepFile = file.replace(/\.log$/, "-" + step + ".log");
    event("gate step " + step + " start log=" + stepFile);
    const started = Date.now();
    // ★ Each step streams to its own file and never into memory. Captured output was capped at
    // spawnSync default of 1 MiB, the test step prints far more, and overrunning the cap killed it
    // with no exit code (rc=null), which read as a red with no failing test.
    // Every command of a part runs, so a red part names every reason; the first red one decides.
    let r;
    for (const [bin, args, { timeoutMs } = {}] of commands) {
      const fd = openSync(stepFile, "a");
      let one;
      try {
        if (commands.length > 1) writeSync(fd, "\n$ " + bin + " " + args.join(" ") + "\n");
        const commandStarted = Date.now();
        one = spawnSync(bin, args, {
          cwd: MANIFEST.checkout,
          env,
          stdio: ["ignore", fd, fd],
          ...(timeoutMs ? { timeout: timeoutMs } : {}),
        });
        // A bounded command that runs out of time names its bound, not only the signal.
        if (timeoutMs && one.error && one.error.code === "ETIMEDOUT") {
          const note =
            bin +
            " " +
            args.join(" ") +
            " timed out after " +
            Math.round(timeoutMs / 60000) +
            " minutes";
          writeSync(fd, "\n" + note + "\n");
          log("  " + note);
        }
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
      // Plugins the Dockerfile leaves out unless named, each built in because a carried patch changes it.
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
  // A local build has the image on this host, so it is checked here; a registry build pushes it, and the
  // release job checks the pushed image before publishing it. Either way an image that lacks a plugin a
  // carried patch changes goes no further (azuretek/nucleo#394).
  if (!REGISTRY) {
    const missing = checkImage({ root: MANIFEST.checkout, manifest: MANIFEST, imageRef: image });
    for (const p of missing) log("FAIL " + p);
    event("build plugins " + (missing.length ? "missing " + missing.length : "ok") + " " + image);
    if (missing.length) throw new Error("the image lacks a plugin a carried patch changes");
    log("the image carries every plugin the carried patches change");
  }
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
  // The release job's next step reads the tag this published (scripts/client-contract.mjs dispatch).
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "tag=" + tag + "\n");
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
  repin,
  verify,
  gate,
  build,
  publish,
  status,
  "release-dev": releaseDev,
  "build-number": buildNumber,
};
const USAGE =
  "usage: nucleo.mjs repin [--tag <tag>] [--dry-run] | verify | gate | build [--dry-run] | publish [--dry-run] [--release] | status | release-dev [--dry-run] | build-number";
// An unknown argument is a refusal, never ignored: `gate --help` once ran a full gate on a host that
// must never run one.
const FLAGS = {
  gate: ["lint", "tests"],
  repin: ["--dry-run", "--tag"],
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
// A flag that takes a value (--tag) carries it as the next argument.
const stray = ARGS.slice(1).filter(
  (a, i, all) => !(FLAGS[CMD] || []).includes(a) && !(i > 0 && all[i - 1] === "--tag"),
);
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
