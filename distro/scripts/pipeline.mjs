#!/usr/bin/env node
// Núcleo pipeline: the whole build as ordered stages, with a run record that binds every artifact to
// the commit it came from.
//
// Upstream OpenClaw cuts a release the same way in spirit: stages wired as reusable pieces, an exact
// source SHA behind every artifact, a candidate REUSED rather than rebuilt when its inputs have not
// changed, and a record that can be read back afterwards. This is that discipline at the scale of our
// own machines, and it replaces shell chains living in scratch, which cannot be diffed or rolled back.
//
//   node scripts/pipeline.mjs run [--tag <tag>] [--from <stage>] [--only a,b] [--dry-run] [--reuse]
//   node scripts/pipeline.mjs status
//
// Stages in order: assemble, verify, handoff, gate, build, publish. assemble merges an upstream release
// into main on a re-pin branch, verify checks it, and handoff pushes that branch for its pull request;
// main itself only ever moves by a merged pull request.
// A stage that fails stops the run. Nothing downstream of a failure executes.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadManifest, repinBranchName } from "./manifest.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const MANIFEST = loadManifest(join(ROOT, "nucleo.json"));
const NUCLEO = join(HERE, "nucleo.mjs");
// ★ The host-local override carries this host checkout and log paths, and both scripts must read the
// same one. Without it the pipeline wrote its records to the committed placeholder path, which is a
// path that does not exist here; and an unresolved placeholder is a refusal, never a guess.
const LOCAL = join(HERE, "..", "nucleo.local.json");
if (existsSync(LOCAL)) Object.assign(MANIFEST, JSON.parse(readFileSync(LOCAL, "utf8")));
{
  const unresolved = [MANIFEST.checkout, MANIFEST.logs].filter(
    (p) => typeof p === "string" && p.indexOf("USER") !== -1,
  );
  if (unresolved.length) {
    throw new Error(
      "unresolved host path in the manifest: " +
        unresolved.join(", ") +
        ". Set nucleo.local.json beside the manifest for this host.",
    );
  }
}

// ★ Run records and stage logs belong where the manifest says logs live, not inside the
// checkout: a record carries the host path of its own log, and a host path must never reach a
// published tree. The host-local override names this host log root.
const LOG_ROOT = MANIFEST.logs || join(ROOT, "logs");
const RUNS = join(LOG_ROOT, "runs");

const argv = process.argv.slice(2);
const CMD = argv.find((a) => !a.startsWith("-")) ?? "status";
const has = (n) => argv.includes(n);
const val = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
};
const ASSEMBLY = val("--assembly") ?? "";
const TAG = val("--tag") ?? MANIFEST.pinnedTag;
const REPIN_BRANCH = repinBranchName(TAG);
const dry = has("--dry-run");

function shell(command, cwd) {
  const r = spawnSync("sh", ["-c", command], {
    cwd: cwd ?? MANIFEST.checkout,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  return { status: r.status ?? 1, out: (r.stdout || "") + (r.stderr || "") };
}
function git(args) {
  const r = spawnSync("git", args, { cwd: MANIFEST.checkout, encoding: "utf8" });
  return (r.stdout || "").trim();
}

const STAGES = [
  { name: "assemble", where: "assembly", cmd: "node " + NUCLEO + " repin --tag " + TAG },
  { name: "verify", where: "assembly", cmd: "node " + NUCLEO + " verify" },
  {
    // A new branch, never a force push: main moves only by a merged pull request.
    name: "handoff",
    where: "assembly",
    cmd:
      "git -C " +
      MANIFEST.checkout +
      " push " +
      MANIFEST.fork.remote +
      " " +
      REPIN_BRANCH +
      ":refs/heads/" +
      REPIN_BRANCH,
  },
  { name: "gate", where: "machine", cmd: "node " + NUCLEO + " gate" },
  { name: "build", where: "machine", cmd: "node " + NUCLEO + " build" },
  { name: "publish", where: "machine", cmd: "node " + NUCLEO + " publish" },
];

// A run's inputs are the pin and the main it merged onto. Every change reaches main as a pull request,
// so main's commit is the whole of what we carry; there is no per-patch branch to read.
function inputs() {
  return {
    pin: MANIFEST.pinnedCommit,
    distro: git(["rev-parse", MANIFEST.fork.remote + "/" + MANIFEST.distroBranch]),
  };
}
const sameInputs = (a, b) => Boolean(a && a.pin === b.pin && a.distro === b.distro);

function latest() {
  if (!existsSync(RUNS)) return null;
  const out = spawnSync(
    "sh",
    ["-c", "ls -1t " + JSON.stringify(RUNS) + "/*.json 2>/dev/null | head -1"],
    { encoding: "utf8" },
  ).stdout.trim();
  if (!out) return null;
  try {
    return { path: out, record: JSON.parse(readFileSync(out, "utf8")) };
  } catch {
    return null;
  }
}

function status() {
  const now = inputs();
  console.log("pin    " + MANIFEST.pinnedTag + "  " + now.pin.slice(0, 12));
  console.log("distro " + MANIFEST.distroBranch + "  " + now.distro.slice(0, 12));
  const last = latest();
  if (!last) {
    console.log("no run recorded");
    return;
  }
  console.log("last   " + last.record.id + " -> " + last.record.result);
  for (const s of last.record.stages ?? [])
    console.log(
      "       " +
        s.name.padEnd(9) +
        s.status +
        (s.seconds === undefined ? "" : "  " + s.seconds + "s"),
    );
  const same = sameInputs(last.record.inputs, now);
  console.log(
    "inputs " +
      (same
        ? "unchanged since that run, so its candidate can be reused"
        : "have changed since that run"),
  );
}

// Machine-readable form: whether the last run already merged this pin onto this main.
function statusJson() {
  const now = inputs();
  const last = latest();
  const inputsUnchanged = sameInputs(last?.record.inputs, now);
  console.log(
    JSON.stringify({
      pin: now.pin,
      distro: now.distro,
      lastRun: last?.record.id ?? null,
      inputsUnchanged,
    }),
  );
}

function pipeline() {
  let stages = STAGES;
  const only = (val("--only") ?? "").split(",").filter(Boolean);
  if (only.length) stages = stages.filter((s) => only.includes(s.name));
  const from = val("--from");
  if (from) {
    const i = stages.findIndex((s) => s.name === from);
    if (i > 0) stages = stages.slice(i);
  }

  const now = inputs();
  if (has("--reuse")) {
    const last = latest();
    if (last && last.record.result === "green" && sameInputs(last.record.inputs, now)) {
      console.log(
        "reusing the candidate recorded in " + last.record.id + ": the inputs are unchanged",
      );
      stages = stages.filter((s) => s.name !== "assemble" && s.name !== "verify");
    }
  }

  if (!dry) {
    // The caches a run reuses only grow, so they are bounded before every run that would add to them.
    const bound = spawnSync(process.execPath, [join(HERE, "cache-bound.mjs"), MANIFEST.checkout], {
      encoding: "utf8",
    });
    process.stdout.write(bound.stdout + bound.stderr);
    if (bound.status !== 0) {
      process.exitCode = 1;
      return;
    }
  }

  mkdirSync(RUNS, { recursive: true });
  const id = new Date().toISOString().replace(/[:.]/g, "-");
  const record = {
    id,
    startedAt: new Date().toISOString(),
    pinTag: MANIFEST.pinnedTag,
    inputs: now,
    stages: [],
    result: "running",
  };
  const recordPath = join(RUNS, id + ".json");
  const logPath = join(LOG_ROOT, "pipeline-" + id + ".log");

  console.log("run " + id + "  pin " + MANIFEST.pinnedTag + "  distro " + now.distro.slice(0, 12));
  for (const stage of stages) {
    process.stdout.write("  " + stage.name.padEnd(9));
    if (dry) {
      console.log("would run: " + stage.cmd);
      record.stages.push({ name: stage.name, status: "dry-run" });
      continue;
    }
    const started = Date.now();
    const command =
      stage.where === "assembly" && ASSEMBLY
        ? ASSEMBLY + " " + JSON.stringify(stage.cmd)
        : stage.cmd;
    const r = shell(command);
    const seconds = Math.round((Date.now() - started) / 1000);
    appendFileSync(
      logPath,
      "\n### " + stage.name + " rc=" + r.status + " " + seconds + "s\n" + r.out.slice(-4000) + "\n",
    );
    const ok = r.status === 0;
    record.stages.push({ name: stage.name, status: ok ? "ok" : "failed", seconds, log: logPath });
    console.log(ok ? "ok " + seconds + "s" : "FAILED " + seconds + "s");
    if (!ok) {
      record.result = "red at " + stage.name;
      record.finishedAt = new Date().toISOString();
      writeFileSync(recordPath, JSON.stringify(record, null, 2) + "\n");
      console.log("stopped at " + stage.name + ", nothing downstream ran. record: " + recordPath);
      process.exitCode = 1;
      return;
    }
  }
  record.result = "green";
  record.finishedAt = new Date().toISOString();
  record.repinBranch = REPIN_BRANCH;
  record.repinHead = git(["rev-parse", "--verify", "-q", REPIN_BRANCH]);
  writeFileSync(recordPath, JSON.stringify(record, null, 2) + "\n");
  console.log("run " + id + " green. record: " + recordPath);
}

if (CMD === "run") pipeline();
else if (CMD === "status") {
  if (has("--json")) statusJson();
  else status();
} else {
  console.error(
    "usage: pipeline.mjs run [--tag <tag>] [--from s] [--only a,b] [--dry-run] [--reuse] [--assembly <prefix>] | status",
  );
  process.exit(2);
}
