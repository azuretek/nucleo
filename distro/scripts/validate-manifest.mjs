#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
// Validates the manifest. The manifest is the single owner of every shared value, so a
// malformed one has to fail here rather than at build time on a host.
//
// ★ Shape is read from the manifest that exists, not from a guess at it. The first
// version of this file checked a "name" key that the manifest has never had, which is a
// validator lying about a real file.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkParts } from "./gate-parts.mjs";
import { checkPlan } from "./image-extensions.mjs";
import { PATCH_DIR, patchFileName, readPatchFiles } from "./manifest.mjs";
import { checkPatchesDoc } from "./patches-doc.mjs";

// Every file is read from the distro/ this script lives in, never from the current directory, so the
// check gives one answer whether it runs from distro/, as CI does, or from the repository root.
const scriptsDir = dirname(fileURLToPath(import.meta.url));
const distroDir = join(scriptsDir, "..");

const m = JSON.parse(readFileSync(join(distroDir, "nucleo.json"), "utf8"));
const problems = [];
const need = (cond, msg) => {
  if (!cond) problems.push(msg);
};

need(
  typeof m.pinnedTag === "string" && /^v\d{4}\.\d+\.\d+$/.test(m.pinnedTag),
  `pinnedTag must look like v<year>.<minor>.<patch>, got ${JSON.stringify(m.pinnedTag)}`,
);
need(typeof m.distroBranch === "string" && m.distroBranch, "distroBranch is required");
// ★ The fork main IS the distribution: it carries the pin plus our adapted patches, so
// branch name != pin version. The two assertions that demanded otherwise were removed on
// purpose (they rejected the manifest we actually use). What replaces them checks the
// versioning rule, which is the thing that was really load-bearing.
need(
  typeof m.version === "string" && /^\d+\.\d+\.\d+$/.test(m.version),
  `version must be plain semver on our own line, never upstream's, got ${JSON.stringify(m.version)}`,
);
need(
  typeof m.current === "string" && /^\d+\.\d+\.\d+$/.test(m.current),
  "current must be plain semver: the version a deployment reports today",
);
need(
  m.current !== m.version,
  "current and version must differ: version is the one in development, so the dev line is ahead of what is deployed",
);
need(typeof m.image?.name === "string" && m.image.name, "image.name is required");
need(
  typeof m.image?.devTagScheme === "string" && m.image.devTagScheme.includes("<version>"),
  "image.devTagScheme must carry <version>: an image tag is our version, not upstream's",
);
need(
  typeof m.image?.releaseTagScheme === "string" && m.image.releaseTagScheme.includes("<version>"),
  "image.releaseTagScheme must carry <version>",
);
need(Array.isArray(m.gates) && m.gates.length > 0, "gates must be a non-empty array");
need(
  !m.gates.includes("build"),
  "build is not a gate: the image build after a green gate is the one compile of the tree",
);

need(m.upstream?.remote && m.upstream?.repo, "upstream.remote and upstream.repo are required");
need(m.fork?.remote && m.fork?.repo, "fork.remote and fork.repo are required");
need(
  m.patchPolicy === "upstream-first",
  `patchPolicy must be upstream-first, got ${JSON.stringify(m.patchPolicy)}`,
);
need(
  m.refuseShallowClone === true,
  "refuseShallowClone must be true: a re-pin merges an upstream release and needs history",
);
need(
  m.image?.tagScheme === undefined,
  "image.tagScheme is gone: the tag scheme always carries our version now",
);
need(
  typeof m.image?.buildCache === "string" &&
    /^[a-z0-9][a-z0-9._/-]*:[A-Za-z_][A-Za-z0-9_.-]*$/.test(m.image.buildCache),
  "image.buildCache must be name:tag with a tag no version can take: the registry reference the image build keeps its layer cache in",
);
need(
  Number.isInteger(m.image?.keepDevImages) && m.image.keepDevImages >= 1,
  "image.keepDevImages must be a positive integer: the rule bounds how many dev images we keep",
);
need(
  ["title", "description", "url", "documentation"].every(
    (k) => typeof m.image?.labels?.[k] === "string" && m.image.labels[k],
  ) && m.image.labels.source === undefined,
  "image.labels must name title, description, url and documentation, and never source, which the build derives from fork.repo",
);
need(
  typeof m.devTagScheme === "string" && m.devTagScheme.includes("<sha>"),
  "the dev git tag must carry <sha>, matching nucleo-client and cuate",
);
need(
  typeof m.devBuildNumber === "string" && m.devBuildNumber,
  "devBuildNumber must state where <build> comes from",
);
need(
  m.patches === undefined,
  "nucleo.json must not list patches: each carried patch is one file under " + PATCH_DIR + "/",
);
let patchFiles = [];
try {
  patchFiles = readPatchFiles(join(distroDir, PATCH_DIR));
} catch (error) {
  problems.push(PATCH_DIR + "/ holds a file that is not JSON: " + error.message);
}
need(patchFiles.length > 0, PATCH_DIR + "/ must hold at least one patch file");
need(
  typeof m.pinnedCommit === "string" && /^[0-9a-f]{40}$/.test(m.pinnedCommit),
  "pinnedCommit must be the pin commit, which is the base every measurement uses",
);

// ★ Our own scripts are code, and a syntax error in one of them is invisible to a text scan.
// This check is why a broken nucleo.mjs can never reach a host again.
for (const f of readdirSync(scriptsDir)) {
  if (!f.endsWith(".mjs")) continue;
  const r = spawnSync(process.execPath, ["--check", join(scriptsDir, f)], { encoding: "utf8" });
  need(
    r.status === 0,
    "scripts/" + f + " does not parse: " + String(r.stderr || "").split("\n")[0],
  );
}

// ★ A patch's identity is its name, kept in the `branch` field, so the file is named after it and nothing
// else numbers it. It is a name, not a ref: every patch lives on main, and no per-patch branch is read.
// `pr` is required, null when the patch has no pull request yet, and `prRepo` says whose it is.
const PATCH_KEYS = new Set([
  "branch",
  "carriedSince",
  "pr",
  "prRepo",
  "issue",
  "runner",
  "subject",
  "featureOrFix",
  "tests",
  "upstream",
]);
// A real calendar day written YYYY-MM-DD, so the listed order is the order of the dates.
const isDay = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value + "T00:00:00Z");
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
};
const seenBranches = new Set();
for (const p of patchFiles) {
  const at = PATCH_DIR + "/" + p.file;
  for (const key of Object.keys(p)) {
    need(PATCH_KEYS.has(key), `${at}: unknown key ${JSON.stringify(key)}`);
  }
  need(typeof p.branch === "string" && p.branch, `${at}: branch is required`);
  if (typeof p.branch === "string" && p.branch) {
    need(
      !p.branch.includes("__") && /^[A-Za-z0-9._/-]+$/.test(p.branch),
      `${at}: branch must use letters, digits, . _ - and / without "__", so its file name maps back to it`,
    );
    need(p.file === patchFileName(p.branch), `${at}: must be named ${patchFileName(p.branch)}`);
    if (seenBranches.has(p.branch)) problems.push(`duplicate patch name: ${p.branch}`);
    seenBranches.add(p.branch);
  }
  need(
    isDay(p.carriedSince),
    `${at}: carriedSince must be the date the patch was first carried, YYYY-MM-DD`,
  );
  need(typeof p.subject === "string" && p.subject, `${at}: subject is required`);
  need(typeof p.featureOrFix === "string" && p.featureOrFix, `${at}: featureOrFix is required`);
  need(
    Array.isArray(p.tests) && p.tests.every((t) => typeof t === "string" && t),
    `${at}: tests must be an array of paths`,
  );
  need(
    p.pr === null || (Number.isInteger(p.pr) && p.pr > 0),
    `${at}: pr must be the pull request number, or null when there is none yet`,
  );
  if (Number.isInteger(p.pr)) {
    need(
      p.prRepo === "upstream" || p.prRepo === "fork",
      `${at}: prRepo must be "upstream" or "fork" whenever pr is set`,
    );
  } else {
    need(p.prRepo === undefined, `${at}: prRepo belongs only with a pr`);
  }
  need(
    p.issue === undefined || (Number.isInteger(p.issue) && p.issue > 0),
    `${at}: issue must be the fork issue number when set`,
  );
  need(p.runner === undefined || p.runner === "repo", `${at}: runner must be "repo" when set`);
  // The fork's triage of where the patch goes upstream, which the carry drive files in `order`.
  if (p.upstream !== undefined) {
    const u = p.upstream;
    const ok = u && typeof u === "object" && !Array.isArray(u);
    need(ok, `${at}: upstream must be an object`);
    if (ok) {
      for (const key of Object.keys(u)) {
        need(
          ["disposition", "reason", "order", "after"].includes(key),
          `${at}: upstream has unknown key ${JSON.stringify(key)}`,
        );
      }
      need(
        u.disposition === "file" || u.disposition === "distro-only",
        `${at}: upstream.disposition must be "file" or "distro-only"`,
      );
      need(typeof u.reason === "string" && u.reason, `${at}: upstream.reason is required`);
      need(
        u.order === undefined || (Number.isInteger(u.order) && u.order >= 0),
        `${at}: upstream.order must be a whole number`,
      );
      need(
        u.disposition === "file" || (u.order === undefined && u.after === undefined),
        `${at}: a distro-only patch takes no order or after`,
      );
      need(
        u.after === undefined ||
          (Array.isArray(u.after) && u.after.every((b) => typeof b === "string" && b)),
        `${at}: upstream.after must be an array of patch names`,
      );
    }
  }
}
// Every upstream.after names a carried patch.
for (const p of patchFiles) {
  for (const b of p.upstream?.after ?? []) {
    need(
      seenBranches.has(b),
      `${PATCH_DIR}/${p.file}: upstream.after names ${b}, which is not a carried patch`,
    );
  }
}

// A retired patch keeps its decision beside its branch; a branch carried again leaves the list.
need(Array.isArray(m.retired), "retired must be an array");
const seenRetired = new Set();
for (const [i, r] of (m.retired || []).entries()) {
  need(typeof r.branch === "string" && r.branch, `retired[${i}].branch is required`);
  need(typeof r.subject === "string" && r.subject, `retired[${i}].subject is required`);
  need(typeof r.retiredOn === "string" && r.retiredOn, `retired[${i}].retiredOn is required`);
  need(typeof r.reason === "string" && r.reason, `retired[${i}].reason is required`);
  if (seenRetired.has(r.branch)) problems.push(`duplicate retired branch: ${r.branch}`);
  seenRetired.add(r.branch);
  if (seenBranches.has(r.branch)) {
    problems.push(`${r.branch} is both carried and retired; remove it from retired`);
  }
}

if (!problems.length) {
  for (const p of checkPatchesDoc(distroDir, { ...m, patches: patchFiles })) problems.push(p);
}

// The CI lint and tests jobs are built from these lists, so one that drops or repeats work fails here.
for (const p of checkParts("lint", m.lintParts)) problems.push(`lintParts: ${p}`);
for (const p of checkParts("tests", m.testParts)) problems.push(`testParts: ${p}`);

// Every plugin a carried patch changes ships in the image, or this manifest says why it does not. A patch
// to a plugin upstream leaves out of its image otherwise ships nowhere, which is how every iMessage patch
// went unshipped through 0.0.1-dev.193 (azuretek/nucleo#394).
// It reads the source tree around this manifest, so a copy of distro/ on its own, which the manifest
// tests validate, says it was not checked; in the tree a failure to read the diff is a failure.
const sourceRoot = join(distroDir, "..");
if (existsSync(join(sourceRoot, "extensions")) && existsSync(join(sourceRoot, "package.json"))) {
  try {
    for (const p of await checkPlan({ root: sourceRoot, manifest: m })) problems.push(p);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
} else {
  console.log("image plan not checked: no source tree around this manifest");
}

if (problems.length) {
  for (const p of problems) console.log(`FAIL ${p}`);
  process.exit(1);
}
console.log(
  `manifest ok: pin=${m.pinnedTag} branch=${m.distroBranch} patches=${patchFiles.length} gates=${m.gates.join(",")}`,
);
