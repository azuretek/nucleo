#!/usr/bin/env node
// Checks the BEHAVIOUR each patch exists for, against a checkout.
//
// ★ Why feature or fix and not the diff: a patch is carried because a feature or fix is missing. If the
// pinned release already has that feature or fix, the port does not matter, and if upstream supplies
// it later the same check keeps passing. So each patch names the tests that encode its feature or fix,
// and passing those tests is the acceptance criterion, never "our diff applied".
//
// Usage: node scripts/patch-tests.mjs <checkout> [patchNumber]
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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
const checkoutArg = process.argv[2];
const manifest = JSON.parse(readFileSync(findManifest(checkoutArg), "utf8"));
const checkout = checkoutArg || manifest.checkout;
const only = process.argv[3] ? Number(process.argv[3]) : null;
if (!existsSync(checkout)) {
  console.error("checkout not found: " + checkout);
  process.exit(2);
}

const patches = manifest.patches.filter((p) => (only ? p.n === only : true));
let held = 0;
const missing = [];

// ★ A patch opts into the repository's own test runner with "runner": "repo"; every other patch keeps
// bare Vitest, because some carried tests have only ever passed there and moving them is a change of
// its own. For opted-in patches the E2E runtime is prepared ONCE per gate run, by the setup upstream's
// E2E Vitest config runs, and reused the way the repository runner reuses its own preparation; left to
// each patch, every one listing an E2E test rebuilt the whole tree inside its own bound and timed out.
const usesRepoRunner = (p) => p.runner === "repo";
const E2E_TEST = /\.e2e\.test\.[cm]?[jt]s$/;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const E2E_SETUP = "test/vitest/vitest.e2e.global-setup.ts";
const PREPARE_MS = 45 * 60 * 1000;
const runnerEnv = { ...process.env };
let e2eFailure = null;
if (patches.some((p) => usesRepoRunner(p) && (p.tests || []).some((file) => E2E_TEST.test(file)))) {
  if (existsSync(join(checkout, E2E_SETUP))) {
    console.log("   preparing the E2E runtime once for repo-runner patches (" + E2E_SETUP + ")");
    const prep = spawnSync(
      process.execPath,
      [
        "--import",
        "./scripts/tsx.mjs",
        "--input-type=module",
        "-e",
        "const setup = await import(" +
          JSON.stringify("./" + E2E_SETUP) +
          "); await setup.default();",
      ],
      {
        cwd: checkout,
        encoding: "utf8",
        maxBuffer: 1 << 30,
        timeout: PREPARE_MS,
        killSignal: "SIGTERM",
      },
    );
    if (prep.status === 0) {
      runnerEnv.OPENCLAW_E2E_USE_PREBUILT_DIST = "1";
    } else {
      e2eFailure =
        "E2E runtime preparation failed (rc=" + prep.status + ", signal=" + prep.signal + ")";
      console.log(String((prep.stdout || "") + (prep.stderr || "")).slice(-6000));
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
  patches.some(
    (p) =>
      usesRepoRunner(p) &&
      (p.tests || []).some((file) => file.startsWith("ui/") && E2E_TEST.test(file)),
  )
) {
  console.log("   preparing Control UI assets once for repo-runner browser readers");
  const ui = spawnSync(process.execPath, ["scripts/ui.js", "build"], {
    cwd: checkout,
    env: process.env,
    stdio: ["ignore", "inherit", "inherit"],
    timeout: PREPARE_MS,
    killSignal: "SIGTERM",
  });
  if (ui.status !== 0) {
    e2eFailure = "Control UI preparation failed (rc=" + ui.status + ", signal=" + ui.signal + ")";
    console.log(e2eFailure);
  }
}
// ★ Patches that share a runner share one start of it. Every start transforms the same module graph
// again, so one start per patch spent most of the step starting up. Every listed file still runs,
// once, and a red shared run stays red: its patches are reported unsatisfied together and nothing is
// rerun in subsets, because a subset rerun can only turn a red into a green.
// ★ Bounded per run. An unbounded wait means one hung integration test stalls the whole suite
// silently, which is indistinguishable from "still working" and wastes the run. A shared run keeps
// the budget its patches had between them, so sharing a start never tightens or loosens the bound.
const PER_PATCH_MS = 10 * 60 * 1000;
const repoRunner = ["scripts/tsx.mjs", "scripts/test-projects.mts"];
const shared = {
  vitest: { label: "bare Vitest", patches: [], files: new Set() },
  repo: { label: "repository runner", patches: [], files: new Set() },
};
const report = (p, mark, text) =>
  console.log(String(p.n).padStart(2) + " " + p.branch.padEnd(46) + mark + " " + text);
const timeoutNote = (ms) =>
  console.log(
    "     timed out after " +
      Math.round(ms / 60000) +
      " minutes; a bounded failure is a result, an unbounded one is not",
  );
for (const p of patches) {
  // The step definition names the patches it covers, so a patch never has to know about the
  // build. A patch with no test file of its own is satisfied only when a declared step covers it.
  const coveringStep = (manifest.buildSteps || []).find(
    (step) => Array.isArray(step.covers) && step.covers.includes(p.branch),
  );
  if (!(p.tests || []).length && coveringStep) {
    held += 1;
    report(p, " GATE ", " covered by the " + coveringStep.name + " step");
    continue;
  }
  const files = (p.tests || []).filter((f) => existsSync(checkout + "/" + f));
  if (!files.length || files.length !== (p.tests || []).length) {
    report(p, " FAIL ", " one or more declared tests are absent from this tree");
    missing.push(p.branch + " (tests absent)");
    continue;
  }
  const nodeTests = files.every((file) => file.startsWith("distro/") && file.endsWith(".test.mjs"));
  // An opted-in patch runs through the checkout's own test runner, the command `pnpm test` runs. It
  // routes each file to the config that owns it and prepares the compiled workers some tests need;
  // under bare Vitest those tests fail for want of a runtime they never run without.
  const repo = !nodeTests && usesRepoRunner(p);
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
  if (repo && e2eFailure && files.some((file) => E2E_TEST.test(file))) {
    report(p, " FAIL ", " " + e2eFailure);
    missing.push(p.branch + " (E2E runtime)");
    continue;
  }
  if (!nodeTests) {
    const group = shared[repo ? "repo" : "vitest"];
    group.patches.push(p);
    for (const file of testFiles) {
      group.files.add(file);
    }
    continue;
  }
  // Our own Node tests start in milliseconds, so each patch keeps its own run and its own verdict.
  const r = spawnSync(process.execPath, ["--test", ...files], {
    cwd: checkout,
    env: process.env,
    encoding: "utf8",
    maxBuffer: 1 << 30,
    timeout: PER_PATCH_MS,
    killSignal: "SIGTERM",
  });
  const timedOut = r.signal === "SIGTERM" || String(r.error && r.error.code).includes("ETIMEDOUT");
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
for (const [name, group] of Object.entries(shared)) {
  if (!group.patches.length) {
    continue;
  }
  const files = [...group.files];
  const bound = PER_PATCH_MS * group.patches.length;
  console.log(
    "   " +
      group.label +
      ": one run of " +
      files.length +
      " unique files for " +
      group.patches.length +
      " patches",
  );
  const started = Date.now();
  // The output streams to the step log as it is written, so a red run shows its failing test
  // there and a large run is never held in memory.
  const r = spawnSync(
    name === "repo" ? process.execPath : "pnpm",
    name === "repo"
      ? ["--import", "./" + repoRunner[0], repoRunner[1], ...files]
      : ["exec", "vitest", "run", ...files],
    {
      cwd: checkout,
      env: name === "repo" ? runnerEnv : process.env,
      stdio: ["ignore", "inherit", "inherit"],
      timeout: bound,
      killSignal: "SIGTERM",
    },
  );
  const timedOut = r.signal === "SIGTERM" || String(r.error && r.error.code).includes("ETIMEDOUT");
  const ok = r.status === 0;
  console.log(
    "   " +
      group.label +
      ": rc=" +
      r.status +
      (r.signal ? " signal=" + r.signal : "") +
      (r.error ? " error=" + r.error.message : "") +
      " in " +
      Math.round((Date.now() - started) / 1000) +
      "s",
  );
  for (const p of group.patches) {
    if (ok) {
      held += 1;
    } else {
      missing.push(p.branch + " (shared " + group.label + " run)");
    }
    report(p, ok ? " HELD " : timedOut ? " TIME " : " FAIL ", p.featureOrFix.slice(0, 58));
  }
  if (timedOut) {
    timeoutNote(bound);
  }
}
console.log("== patch tests held=" + held + " of " + patches.length + " ==");
if (missing.length) {
  console.log("== not satisfied: " + missing.join(", ") + " ==");
  process.exitCode = 1;
}
