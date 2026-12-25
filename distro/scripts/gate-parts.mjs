#!/usr/bin/env node
// Splits the lint and tests gate steps into parts that run as parallel CI jobs.
//
// ★ One owner for the split. The manifest's `lintParts` and `testParts` list the parts, this module
// says what each part runs, and the workflow builds its job matrices from `--matrix` here, so the
// jobs and the partition can never disagree. A list that leaves any work out, or runs any twice, is
// refused. No part at all runs the whole step in one process, as the assembly host's gate does.
//
// A part is a comma list of selectors.
//
// tests:
//   node          our own Node tests (distro/*.test.mjs), one run per patch
//   vitest[:k/n]  every bare-Vitest file, or the k-th of n slices
//   repo[:k/n]    every repository-runner file that is not E2E, or the k-th of n slices
//   e2e           every repository-runner E2E file, after the E2E runtime is prepared once
//
// lint, the split upstream's own CI uses on hosted runners:
//   core[:k/n]        upstream's core oxlint Programs, or the k-th of n stripes
//   extensions[:k/n]  upstream's plugin oxlint Programs, or the k-th of n stripes
//   rest              upstream's lint without those: the Control UI i18n check, the scripts
//                     oxlint Program and stylelint
//   types[:k/n]       upstream's core test type-check graphs (tsgo:core:test), or the k-th of n
//                     stripes, with the flags upstream's hosted test-types jobs pass
//   typesother        the other graphs of upstream's check:test-types: the plugin test graph
//                     (tsgo:extensions:test) and the root test graphs (tsgo:test:root)
//
// With no part set, as on the assembly host, the lint step runs upstream's lint and then its
// check:test-types, each in one process.
//
// Usage: node scripts/gate-parts.mjs --matrix <lint|tests>   print the parts as JSON, or exit 1
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const KINDS = {
  tests: { sliced: ["vitest", "repo"], whole: ["node", "e2e"] },
  lint: { sliced: ["core", "extensions", "types"], whole: ["rest", "typesother"] },
};

// ★ Bounded per command. A type-check command that hangs would otherwise hold its job until the
// workflow's own job limit, with no line saying which command it was. The slower part, types:1/2,
// took 8.5 minutes on a 16-core work host, 6.5 of them the typed runtime dist build its agents-root
// graph needs first; the bound leaves room for a slower hosted runner.
export const TYPES_MS = 30 * 60 * 1000;

// Returns one key per selector of the step: a whole kind is true or false, a sliced kind is null
// (not in this part) or { k, n }.
export function parsePart(step, text) {
  const kinds = KINDS[step];
  if (!kinds) {
    throw new Error("no parts for gate step " + JSON.stringify(step));
  }
  const part = {};
  for (const kind of kinds.whole) {
    part[kind] = false;
  }
  for (const kind of kinds.sliced) {
    part[kind] = null;
  }
  for (const raw of String(text).split(",")) {
    const selector = raw.trim();
    const m = /^([a-z0-9]+)(?::(\d+)\/(\d+))?$/.exec(selector);
    const kind = m && m[1];
    if (!m || !(kinds.whole.includes(kind) || kinds.sliced.includes(kind))) {
      throw new Error("unknown " + step + " part selector: " + JSON.stringify(selector));
    }
    if (part[kind]) {
      throw new Error("selector repeated in one part: " + selector);
    }
    if (kinds.whole.includes(kind)) {
      if (m[2]) {
        throw new Error(kind + " is not sliced: " + selector);
      }
      part[kind] = true;
      continue;
    }
    const slice = m[2] ? { k: Number(m[2]), n: Number(m[3]) } : { k: 1, n: 1 };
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
export function checkParts(step, parts) {
  const kinds = KINDS[step];
  if (!kinds) {
    return ["no parts for gate step " + JSON.stringify(step)];
  }
  if (!Array.isArray(parts) || !parts.length) {
    return [step + " parts must be a non-empty list"];
  }
  const errors = [];
  const parsed = [];
  for (const text of parts) {
    try {
      parsed.push(parsePart(step, text));
    } catch (error) {
      errors.push(error.message);
    }
  }
  if (errors.length) {
    return errors;
  }
  for (const kind of kinds.whole) {
    const count = parsed.filter((p) => p[kind]).length;
    if (count !== 1) {
      errors.push(kind + " must be in exactly one part, found " + count);
    }
  }
  for (const kind of kinds.sliced) {
    const slices = parsed.map((p) => p[kind]).filter(Boolean);
    const sizes = new Set(slices.map((s) => s.n));
    if (sizes.size !== 1) {
      const found = sizes.size ? [...sizes].join(" and ") : "none";
      errors.push(kind + " must be split one way, found " + found);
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

// The commands one lint part runs, in order, as [bin, args] or [bin, args, { timeoutMs }]. Upstream's
// own shard runners do the striping, with the flags upstream's CI passes on hosted runners.
export function lintCommands(text) {
  const part = parsePart("lint", text);
  const shards = ["--import", "tsx", "scripts/run-oxlint-shards.mts"];
  const commands = [];
  if (part.core) {
    commands.push([
      "node",
      [
        ...shards,
        "--only=core",
        "--split-core",
        "--core-stripe=" + part.core.k + "/" + part.core.n,
        "--threads=1",
      ],
    ]);
  }
  if (part.extensions) {
    commands.push([
      "node",
      [
        ...shards,
        "--only=extensions",
        "--extension-stripe=" + part.extensions.k + "/" + part.extensions.n,
        "--threads=1",
      ],
    ]);
  }
  if (part.rest) {
    commands.push(["pnpm", ["run", "lint", "--only=scripts", "--threads=1"]]);
  }
  if (part.types) {
    commands.push([
      "node",
      [
        "scripts/run-tsgo-core-test-shards.mjs",
        "--stripe",
        part.types.k + "/" + part.types.n,
        "--concurrency",
        "2",
      ],
      { timeoutMs: TYPES_MS },
    ]);
  }
  if (part.typesother) {
    commands.push(["pnpm", ["run", "tsgo:extensions:test"], { timeoutMs: TYPES_MS }]);
    commands.push(["pnpm", ["run", "tsgo:test:root"], { timeoutMs: TYPES_MS }]);
  }
  return commands;
}

// The commands the lint step runs with no part set: upstream's lint, then its test type-check.
export function wholeLintCommands() {
  return [
    ["pnpm", ["run", "lint"]],
    ["pnpm", ["run", "check:test-types"], { timeoutMs: 4 * TYPES_MS }],
  ];
}

const MANIFEST_KEY = { lint: "lintParts", tests: "testParts" };

function main() {
  const [flag, step] = process.argv.slice(2);
  if (flag !== "--matrix" || !MANIFEST_KEY[step]) {
    console.error("usage: node scripts/gate-parts.mjs --matrix <lint|tests>");
    process.exit(2);
  }
  const here = fileURLToPath(new URL(".", import.meta.url));
  const manifestPath = process.env.NUCLEO_MANIFEST || join(here, "..", "nucleo.json");
  if (!existsSync(manifestPath)) {
    console.error("no manifest at " + manifestPath);
    process.exit(2);
  }
  const parts = JSON.parse(readFileSync(manifestPath, "utf8"))[MANIFEST_KEY[step]];
  const errors = checkParts(step, parts);
  if (errors.length) {
    console.error(
      MANIFEST_KEY[step] +
        " in " +
        manifestPath +
        " is not a complete split:\n  " +
        errors.join("\n  "),
    );
    process.exit(1);
  }
  console.log(JSON.stringify(parts));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
