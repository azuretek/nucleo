#!/usr/bin/env node
// Splits the patch-test step into parts that run as parallel CI jobs.
//
// ★ One owner for the split. The manifest's `testParts` lists the parts, this module says what each
// part runs, and the workflow builds its job matrix from `--matrix` here, so the jobs and the
// partition can never disagree. A list that leaves any work out, or runs any twice, is refused.
//
// A part is a comma list of selectors:
//   node        our own Node tests (distro/*.test.mjs), one run per patch
//   vitest      every bare-Vitest file;          vitest:k/n  the k-th of n slices
//   repo        every repository-runner file that is not E2E;  repo:k/n  the k-th of n slices
//   e2e         every repository-runner E2E file, after the E2E runtime is prepared once
// No part at all runs everything in one job, as the assembly host's local gate does.
//
// Usage: node scripts/test-parts.mjs --matrix   print the manifest's parts as JSON, or exit 1
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SLICED = ["vitest", "repo"];
const WHOLE = ["node", "e2e"];

// Returns { node, e2e, vitest, repo } where a sliced kind is null (not in this part) or { k, n }.
export function parsePart(text) {
  const part = { node: false, e2e: false, vitest: null, repo: null };
  for (const raw of String(text).split(",")) {
    const selector = raw.trim();
    const m = /^(node|e2e|vitest|repo)(?::(\d+)\/(\d+))?$/.exec(selector);
    if (!m) {
      throw new Error("unknown test part selector: " + JSON.stringify(selector));
    }
    const [, kind, k, n] = m;
    if (WHOLE.includes(kind)) {
      if (k) {
        throw new Error(kind + " is not sliced: " + selector);
      }
      if (part[kind]) {
        throw new Error("selector repeated in one part: " + selector);
      }
      part[kind] = true;
      continue;
    }
    if (part[kind]) {
      throw new Error("selector repeated in one part: " + selector);
    }
    const slice = k ? { k: Number(k), n: Number(n) } : { k: 1, n: 1 };
    if (!(slice.n >= 1 && slice.k >= 1 && slice.k <= slice.n)) {
      throw new Error("slice out of range: " + selector);
    }
    part[kind] = slice;
  }
  return part;
}

// The k-th of n slices of a file list, each file once, in manifest order, dealt round-robin: every
// file lands in exactly one slice and the slices stay even in count.
export function sliceFiles(files, slice) {
  const unique = [...new Set(files)];
  if (!slice || slice.n === 1) {
    return unique;
  }
  return unique.filter((_, i) => i % slice.n === slice.k - 1);
}

// Every whole selector exactly once, and every sliced kind split into one complete set of slices.
export function checkParts(parts) {
  const errors = [];
  if (!Array.isArray(parts) || !parts.length) {
    return ["testParts must be a non-empty list"];
  }
  const parsed = [];
  for (const text of parts) {
    try {
      parsed.push(parsePart(text));
    } catch (error) {
      errors.push(error.message);
    }
  }
  if (errors.length) {
    return errors;
  }
  for (const kind of WHOLE) {
    const count = parsed.filter((p) => p[kind]).length;
    if (count !== 1) {
      errors.push(kind + " must be in exactly one part, found " + count);
    }
  }
  for (const kind of SLICED) {
    const slices = parsed.map((p) => p[kind]).filter(Boolean);
    const sizes = new Set(slices.map((s) => s.n));
    if (sizes.size !== 1) {
      errors.push(
        kind + " must be split one way, found " + (sizes.size ? [...sizes].join(" and ") : "none"),
      );
      continue;
    }
    const [n] = sizes;
    const ks = slices.map((s) => s.k).sort((a, b) => a - b);
    const want = Array.from({ length: n }, (_, i) => i + 1);
    if (ks.join(",") !== want.join(",")) {
      errors.push(kind + " slices must be 1.." + n + " once each, found " + ks.join(","));
    }
  }
  return errors;
}

function main() {
  if (process.argv[2] !== "--matrix") {
    console.error("usage: node scripts/test-parts.mjs --matrix");
    process.exit(2);
  }
  const here = fileURLToPath(new URL(".", import.meta.url));
  const manifestPath = process.env.NUCLEO_MANIFEST || join(here, "..", "nucleo.json");
  if (!existsSync(manifestPath)) {
    console.error("no manifest at " + manifestPath);
    process.exit(2);
  }
  const parts = JSON.parse(readFileSync(manifestPath, "utf8")).testParts;
  const errors = checkParts(parts);
  if (errors.length) {
    console.error(
      "testParts in " + manifestPath + " is not a complete split:\n  " + errors.join("\n  "),
    );
    process.exit(1);
  }
  console.log(JSON.stringify(parts));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
