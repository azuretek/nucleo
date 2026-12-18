import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const repo = new URL("../../", import.meta.url);
const workflow = parse(readFileSync(new URL(".github/workflows/distro.yml", repo), "utf8"));
const GATE = "node distro/scripts/nucleo.mjs gate tests";

// The job is found by the step that runs the tests gate, not by its name.
const testsJob = Object.values(workflow.jobs).find((job) =>
  (job.steps || []).some((step) => step.run === GATE),
);
const beforeGate = () =>
  testsJob.steps.slice(
    0,
    testsJob.steps.findIndex((s) => s.run === GATE),
  );
const restoreOf = (dir) =>
  beforeGate().find(
    (step) => String(step.uses || "").startsWith("actions/cache@") && step.with?.path === dir,
  );

test("every tests part restores the Vitest module cache before the gate runs", () => {
  assert.ok(testsJob, "no job runs the tests gate");
  // Vitest writes its transforms under the checkout unless this variable moves them.
  const config = readFileSync(new URL("test/vitest/vitest.performance-config.ts", repo), "utf8");
  assert.match(config, /path\.join\(cwd, "\.cache", "vitest"\)/);
  assert.equal(testsJob.env?.OPENCLAW_VITEST_FS_MODULE_CACHE_PATH, undefined);

  const step = restoreOf(".cache/vitest");
  assert.ok(step, "the tests job does not restore .cache/vitest");
  const { key, "restore-keys": prefix } = step.with;
  assert.match(key, /\$\{\{ strategy\.job-index \}\}/);
  assert.match(key, /\$\{\{ steps\.vitest-cache\.outputs\.generation \}\}/);
  assert.equal(prefix, key.replace("${{ github.sha }}", ""));

  // An archive built from other transform inputs is never restored.
  const fingerprint = beforeGate().find((s) => s.id === "vitest-cache");
  assert.ok(fingerprint, "no step fingerprints the Vitest transform inputs");
  assert.match(
    fingerprint.run,
    /node \.github\/actions\/setup-node-env\/transform-fingerprint\.mjs/,
  );
  assert.ok(existsSync(new URL(".github/actions/setup-node-env/transform-fingerprint.mjs", repo)));
});

test("every tests part restores the compile caches its runs write", () => {
  assert.ok(restoreOf(testsJob.env.NODE_COMPILE_CACHE), "Node compile cache not restored");
  assert.ok(restoreOf("${{ steps.tsx-cache.outputs.dir }}"), "tsx transform cache not restored");
});
