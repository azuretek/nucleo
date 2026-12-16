#!/usr/bin/env node
// Checks the BEHAVIOUR each patch exists for, against a checkout.
//
// ★ Why feature or fix and not the diff: a patch is carried because a feature or fix is missing. If the
// pinned release already has that feature or fix, the port does not matter, and if upstream supplies
// it later the same check keeps passing. So each patch names the tests that encode its feature or fix,
// and passing those tests is the acceptance criterion, never "our diff applied".
//
// Usage: node scripts/patch-tests.mjs <checkout> [branch] [--list]
//   --list   resolve every patch's tests against the checkout and print the runs, running nothing
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePart, sliceFiles } from "./gate-parts.mjs";
import { loadManifest } from "./manifest.mjs";

// The manifest is found rather than assumed: this script runs both from the skill that owns it
// and from a copy inside a checkout, and a relative path only works from one of those.
function findManifest(checkoutArg) {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const candidates = [
    process.env.NUCLEO_MANIFEST,
    join(here, "..", "nucleo.json"),
    join(here, "nucleo.json"),
    checkoutArg ? join(checkoutArg, "nucleo.json") : null,
    process.cwd() + "/nucleo.json",
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) {
      return c;
    }
  }
  console.error("no nucleo.json found; tried:\n  " + candidates.join("\n  "));
  return process.exit(2);
}
const LIST = process.argv.includes("--list");
const [checkoutArg, onlyBranch] = process.argv.slice(2).filter((arg) => arg !== "--list");
const manifest = loadManifest(findManifest(checkoutArg));
const checkout = checkoutArg || manifest.checkout;
const only = onlyBranch || null;
if (!existsSync(checkout)) {
  console.error("checkout not found: " + checkout);
  process.exit(2);
}

const patches = manifest.patches.filter((p) => (only ? p.branch === only : true));
if (only && !patches.length) {
  console.error("no carried patch on branch " + only);
  process.exit(2);
}
let held = 0;
const missing = [];

// ★ A part is one CI job's share of the step (see gate-parts.mjs). With no part the whole step runs
// here, as it always has on the assembly host: every repository-runner file in one start.
const partText = process.env.NUCLEO_TEST_PART || "";
let part;
try {
  part = partText ? parsePart("tests", partText) : null;
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
const runsAll = !part;
if (part) {
  console.log("   part " + partText);
}
const seconds = (started) => Math.round((Date.now() - started) / 1000);

// ★ A patch opts into the repository's own test runner with "runner": "repo"; every other patch keeps
// bare Vitest, because some carried tests have only ever passed there and moving them is a change of
// its own. For opted-in patches the E2E runtime is prepared ONCE per gate run, by the setup upstream's
// E2E Vitest config runs, and reused the way the repository runner reuses its own preparation; left to
// each patch, every one listing an E2E test rebuilt the whole tree inside its own bound and timed out.
const usesRepoRunner = (p) => p.runner === "repo";
const E2E_TEST = /\.e2e\.test\.[cm]?[jt]s$/;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const E2E_SETUP = "test/vitest/vitest.e2e.global-setup.ts";
// The library that setup calls, which owns the list of commands E2E preparation runs.
const E2E_SETUP_LIB = "scripts/lib/vitest-build-prerequisites.mts";
const PREPARE_MS = 45 * 60 * 1000;
// ★ Bounded per run. An unbounded wait means one hung integration test stalls the whole suite
// silently, which is indistinguishable from "still working" and wastes the run. A shared run keeps
// the budget its patches had between them, so sharing a start never tightens or loosens the bound.
const PER_PATCH_MS = 10 * 60 * 1000;
const repoRunner = ["scripts/tsx.mjs", "scripts/test-projects.mts"];
const report = (p, mark, text) => console.log(p.branch.padEnd(46) + mark + " " + text);
const timeoutNote = (ms) =>
  console.log(
    "     timed out after " +
      Math.round(ms / 60000) +
      " minutes; a bounded failure is a result, an unbounded one is not",
  );

// First pass: check every patch and sort its files into the runner that owns them. Nothing runs yet,
// so a part can take its share of each runner's files.
const nodePatches = [];
const runnerPatches = [];
for (const p of patches) {
  // The step definition names the patches it covers, so a patch never has to know about the
  // build. A patch with no test file of its own is satisfied only when a declared step covers it.
  const coveringStep = (manifest.buildSteps || []).find(
    (step) => Array.isArray(step.covers) && step.covers.includes(p.branch),
  );
  if (!(p.tests || []).length && coveringStep) {
    if (runsAll || part.node) {
      held += 1;
      report(p, " GATE ", " covered by the " + coveringStep.name + " step");
    }
    continue;
  }
  const files = (p.tests || []).filter((f) => existsSync(checkout + "/" + f));
  if (!files.length || files.length !== (p.tests || []).length) {
    report(p, " FAIL ", " one or more declared tests are absent from this tree");
    missing.push(p.branch + " (tests absent)");
    continue;
  }
  const nodeTests = files.every((file) => file.startsWith("distro/") && file.endsWith(".test.mjs"));
  if (nodeTests) {
    nodePatches.push({ p, files });
    continue;
  }
  // An opted-in patch runs through the checkout's own test runner, the command `pnpm test` runs. It
  // routes each file to the config that owns it and prepares the compiled workers some tests need;
  // under bare Vitest those tests fail for want of a runtime they never run without.
  const repo = usesRepoRunner(p);
  if (repo && !repoRunner.every((file) => existsSync(join(checkout, file)))) {
    report(p, " FAIL ", " this tree has no repository test runner (" + repoRunner.join(", ") + ")");
    missing.push(p.branch + " (no test runner)");
    continue;
  }
  // A patch may also list non-test inputs (a tsconfig its typecheck covers). They must exist, but
  // only test files go to the runner, which rejects any explicit target that matches no test file.
  const testFiles = repo ? files.filter((file) => TEST_FILE.test(file)) : files;
  if (!testFiles.length) {
    report(p, " FAIL ", " no test file listed");
    missing.push(p.branch + " (no test file)");
    continue;
  }
  runnerPatches.push({ p, repo, testFiles });
}

// The runs this invocation owns. Each run is one start of a runner over a set of files, and a
// patch is answered by every run that carries one of its files.
const runs = [];
const addRun = (key, label, kind, files) => {
  if (files.length) {
    runs.push({ key, label, kind, files, patches: [] });
  }
};
const bareFiles = runnerPatches.filter((r) => !r.repo).flatMap((r) => r.testFiles);
const repoFiles = runnerPatches.filter((r) => r.repo).flatMap((r) => r.testFiles);
if (runsAll) {
  addRun("vitest", "bare Vitest", "vitest", sliceFiles(bareFiles));
  addRun("repo", "repository runner", "repo", sliceFiles(repoFiles));
} else {
  if (part.vitest) {
    addRun(
      "vitest",
      "bare Vitest " + part.vitest.k + "/" + part.vitest.n,
      "vitest",
      sliceFiles(bareFiles, part.vitest),
    );
  }
  if (part.repo) {
    const plain = repoFiles.filter((file) => !E2E_TEST.test(file));
    addRun(
      "repo",
      "repository runner " + part.repo.k + "/" + part.repo.n,
      "repo",
      sliceFiles(plain, part.repo),
    );
  }
  if (part.e2e) {
    addRun(
      "e2e",
      "repository runner E2E",
      "repo",
      sliceFiles(repoFiles.filter((file) => E2E_TEST.test(file))),
    );
  }
}
for (const run of runs) {
  const owned = new Set(run.files);
  for (const r of runnerPatches) {
    if (r.repo === (run.kind === "repo") && r.testFiles.some((file) => owned.has(file))) {
      run.patches.push(r.p);
    }
  }
}

// A listing proves every patch's declared tests resolve in this tree and shows which run would carry
// them, without starting a runner.
if (LIST) {
  for (const { p, files } of nodePatches) {
    report(p, " LIST ", "node --test, " + files.length + " file(s)");
  }
  for (const run of runs) {
    console.log(
      "   " +
        run.label +
        ": " +
        run.files.length +
        " file(s) for " +
        run.patches.length +
        " patch(es)",
    );
    for (const p of run.patches) {
      report(p, " LIST ", run.label);
    }
  }
  console.log(
    "== patch tests listed=" +
      (nodePatches.length + runnerPatches.length + held) +
      " of " +
      patches.length +
      (missing.length ? "; not resolvable: " + missing.join(", ") : "") +
      " ==",
  );
  process.exit(missing.length ? 1 : 0);
}

// The E2E runtime is prepared only where an E2E file runs, once, and every repository-runner run
// in this invocation reuses it.
const runnerEnv = { ...process.env };
let e2eFailure = null;
const repoRuns = runs.filter((run) => run.kind === "repo");
if (repoRuns.some((run) => run.files.some((file) => E2E_TEST.test(file)))) {
  if (existsSync(join(checkout, E2E_SETUP))) {
    console.log("   preparing the E2E runtime once for repo-runner patches (" + E2E_SETUP + ")");
    const started = Date.now();
    // ★ The runtime graph is built as JavaScript only, the way upstream's own CI builds the
    // runtime its E2E readers use; upstream's setup list still owns every command, and the AI
    // package keeps its declarations. Measured on this gate: with declarations the runtime tsdown
    // took 12m 2s of a 766s preparation. A tree without that list keeps the plain setup.
    const script = existsSync(join(checkout, E2E_SETUP_LIB))
      ? [
          "const { spawnSync } = await import('node:child_process');",
          "const { runE2eGlobalSetup } = await import(" +
            JSON.stringify("./" + E2E_SETUP_LIB) +
            ");",
          "await runE2eGlobalSetup((args, env) => {",
          "  const runtime = args.includes('scripts/prepare-vitest-runtime.mjs');",
          "  const commandEnv = runtime ? { ...env, OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: '1' } : env;",
          "  const r = spawnSync(process.execPath, args, { stdio: 'inherit', env: commandEnv });",
          "  return Promise.resolve(r.status ?? 1);",
          "}, process.env);",
        ].join("\n")
      : "const setup = await import(" +
        JSON.stringify("./" + E2E_SETUP) +
        "); await setup.default();";
    // Streams like the test runs do, so the step log shows where preparation spends its time.
    const prep = spawnSync(
      process.execPath,
      ["--import", "./scripts/tsx.mjs", "--input-type=module", "-e", script],
      {
        cwd: checkout,
        stdio: ["ignore", "inherit", "inherit"],
        timeout: PREPARE_MS,
        killSignal: "SIGTERM",
      },
    );
    console.log("   E2E runtime preparation: rc=" + prep.status + " in " + seconds(started) + "s");
    if (prep.status === 0) {
      runnerEnv.OPENCLAW_E2E_USE_PREBUILT_DIST = "1";
    } else {
      e2eFailure =
        "E2E runtime preparation failed (rc=" + prep.status + ", signal=" + prep.signal + ")";
      console.log(e2eFailure);
    }
  } else {
    e2eFailure = "this tree has no E2E setup (" + E2E_SETUP + ")";
  }
}
// The Gateway fixture serves canonical dist/control-ui, unlike bundled mock readers.
// E2E runtime setup does not build that UI; prepare it before prebuilt admission
// disables the repository runner's normal Control UI prerequisite.
if (
  !e2eFailure &&
  repoRuns.some((run) => run.files.some((file) => file.startsWith("ui/") && E2E_TEST.test(file)))
) {
  console.log("   preparing Control UI assets once for repo-runner browser readers");
  const started = Date.now();
  const ui = spawnSync(process.execPath, ["scripts/ui.js", "build"], {
    cwd: checkout,
    env: process.env,
    stdio: ["ignore", "inherit", "inherit"],
    timeout: PREPARE_MS,
    killSignal: "SIGTERM",
  });
  console.log("   Control UI preparation: rc=" + ui.status + " in " + seconds(started) + "s");
  if (ui.status !== 0) {
    e2eFailure = "Control UI preparation failed (rc=" + ui.status + ", signal=" + ui.signal + ")";
    console.log(e2eFailure);
  }
}
// A patch whose E2E file cannot run is unsatisfied now, and its files leave the shared run: a
// runner started without the runtime those files need would only fail them a second way.
if (e2eFailure) {
  const blocked = new Set();
  for (const run of repoRuns) {
    for (const p of run.patches) {
      const r = runnerPatches.find((x) => x.p === p);
      if (r.testFiles.some((file) => E2E_TEST.test(file)) && !blocked.has(p)) {
        blocked.add(p);
        report(p, " FAIL ", " " + e2eFailure);
        missing.push(p.branch + " (E2E runtime)");
      }
    }
  }
  for (const run of repoRuns) {
    run.patches = run.patches.filter((p) => !blocked.has(p));
    const kept = new Set(
      run.patches.flatMap((p) => runnerPatches.find((x) => x.p === p).testFiles),
    );
    run.files = run.files.filter((file) => kept.has(file));
  }
}

// Our own Node tests start in milliseconds, so each patch keeps its own run and its own verdict.
if (runsAll || part.node) {
  for (const { p, files } of nodePatches) {
    const r = spawnSync(process.execPath, ["--test", ...files], {
      cwd: checkout,
      env: process.env,
      encoding: "utf8",
      maxBuffer: 1 << 30,
      timeout: PER_PATCH_MS,
      killSignal: "SIGTERM",
    });
    const timedOut =
      r.signal === "SIGTERM" || String(r.error && r.error.code).includes("ETIMEDOUT");
    const ok = r.status === 0;
    if (ok) {
      held += 1;
    } else {
      missing.push(p.branch);
    }
    report(p, ok ? " HELD " : timedOut ? " TIME " : " FAIL ", p.featureOrFix.slice(0, 58));
    // A red patch prints its own test output, so the gate log shows the failing assertion
    // rather than a bare FAIL that has to be reproduced by hand.
    if (!ok) {
      console.log(String((r.stdout || "") + (r.stderr || "")).slice(-6000));
    }
    if (timedOut) {
      timeoutNote(PER_PATCH_MS);
    }
  }
}

// ★ Patches that share a runner share one start of it. Every start transforms the same module graph
// again, so one start per patch spent most of the step starting up. Every listed file still runs,
// once, and a red shared run stays red: its patches are reported unsatisfied together and nothing is
// rerun in subsets, because a subset rerun can only turn a red into a green.
// A patch carried by several runs (its files split across parts) holds only when every one is green.
const verdicts = new Map();
for (const run of runs) {
  if (!run.files.length) {
    continue;
  }
  const bound = PER_PATCH_MS * run.patches.length;
  console.log(
    "   " +
      run.label +
      ": one run of " +
      run.files.length +
      " unique files for " +
      run.patches.length +
      " patches",
  );
  const started = Date.now();
  // The output streams to the step log as it is written, so a red run shows its failing test
  // there and a large run is never held in memory.
  // Bare Vitest starts on Node with --js-base-64, as the checkout's own runner does
  // (scripts/lib/vitest-node-args.mts): Node 24 exposes Uint8Array.fromBase64 only behind that V8
  // flag, which NODE_OPTIONS does not accept, and Vitest's worker threads inherit it.
  const r = spawnSync(
    run.kind === "repo" ? process.execPath : "pnpm",
    run.kind === "repo"
      ? ["--import", "./" + repoRunner[0], repoRunner[1], ...run.files]
      : ["exec", "node", "--js-base-64", "node_modules/vitest/vitest.mjs", "run", ...run.files],
    {
      cwd: checkout,
      env: run.kind === "repo" ? runnerEnv : process.env,
      stdio: ["ignore", "inherit", "inherit"],
      timeout: bound,
      killSignal: "SIGTERM",
    },
  );
  const timedOut = r.signal === "SIGTERM" || String(r.error && r.error.code).includes("ETIMEDOUT");
  const ok = r.status === 0;
  console.log(
    "   " +
      run.label +
      ": rc=" +
      r.status +
      (r.signal ? " signal=" + r.signal : "") +
      (r.error ? " error=" + r.error.message : "") +
      " in " +
      seconds(started) +
      "s",
  );
  for (const p of run.patches) {
    const prior = verdicts.get(p);
    if (!prior || prior.ok) {
      verdicts.set(p, { ok, timedOut, label: run.label });
    }
  }
  if (timedOut) {
    timeoutNote(bound);
  }
}
for (const [p, v] of verdicts) {
  if (v.ok) {
    held += 1;
  } else {
    missing.push(p.branch + " (shared " + v.label + " run)");
  }
  report(p, v.ok ? " HELD " : v.timedOut ? " TIME " : " FAIL ", p.featureOrFix.slice(0, 58));
}
const answered = runsAll ? patches.length : held + missing.length;
console.log(
  "== patch tests held=" + held + " of " + answered + (part ? " in part " + partText : "") + " ==",
);
if (missing.length) {
  console.log("== not satisfied: " + missing.join(", ") + " ==");
  process.exitCode = 1;
}
