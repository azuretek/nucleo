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
const afterGate = () => testsJob.steps.slice(testsJob.steps.findIndex((s) => s.run === GATE) + 1);
const isCache = (step) => /^actions\/cache(\/restore|\/save)?@/.test(String(step.uses || ""));
const restoreOf = (dir) =>
  beforeGate().find(
    (step) =>
      /^actions\/cache(\/restore)?@/.test(String(step.uses || "")) && step.with?.path === dir,
  );
const COMPILE_CACHES = [
  "${{ steps.node-compile.outputs.dir }}",
  "${{ steps.tsx-cache.outputs.dir }}",
  ".cache/vitest",
];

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
  // The directory is computed in a step, since an absolute path outside the checkout cannot be
  // written in the job's env without a ".." segment.
  const locate = beforeGate().find((step) => step.id === "node-compile");
  assert.ok(locate, "no step locates the Node compile cache");
  assert.ok(locate.run.includes('echo "NODE_COMPILE_CACHE=$dir" >> "$GITHUB_ENV"'));
  assert.equal(testsJob.env?.NODE_COMPILE_CACHE, undefined);
  const compile = restoreOf("${{ steps.node-compile.outputs.dir }}");
  assert.ok(compile, "Node compile cache not restored");
  // Each part compiles different modules, and a key shared by parallel parts is stored by one.
  assert.match(compile.with.key, /\$\{\{ strategy\.job-index \}\}/);
  assert.equal(compile.with["restore-keys"], compile.with.key.replace("${{ github.sha }}", ""));
  assert.ok(restoreOf("${{ steps.tsx-cache.outputs.dir }}"), "tsx transform cache not restored");
});

// actions/cache saves only when the job succeeds. A part whose cache was evicted then ran cold,
// went red from the slower start and never stored a cache again, so every later run began cold.
test("every compile cache is saved after the gate, a red gate included", () => {
  for (const dir of COMPILE_CACHES) {
    const restore = restoreOf(dir);
    assert.ok(restore, "not restored: " + dir);
    assert.match(
      restore.uses,
      /^actions\/cache\/restore@/,
      dir + " restores with a success-only save",
    );
    assert.ok(restore.id, dir + ": the restore step needs an id for its save");
    const save = afterGate().find(
      (step) => /^actions\/cache\/save@/.test(String(step.uses || "")) && step.with?.path === dir,
    );
    assert.ok(save, "not saved after the gate: " + dir);
    assert.equal(save.with.key, "${{ steps." + restore.id + ".outputs.cache-primary-key }}");
    assert.equal(
      save.if,
      "${{ !cancelled() && steps." + restore.id + ".outputs.cache-hit != 'true' }}",
    );
    assert.equal(save.uses.split("@")[1], restore.uses.split("@")[1], dir + ": one pinned version");
  }
});

// actions/cache refuses a path with a "." or ".." segment: it restores nothing and skips the save
// with only a warning, so the job stays green while the cache is never stored.
test("no cache the tests job restores or saves has a relative path segment", () => {
  const caches = testsJob.steps.filter(isCache);
  assert.ok(caches.length > 0);
  for (const step of caches) {
    for (const entry of String(step.with.path)
      .split("\n")
      .map((line) => line.trim())) {
      if (entry) {
        const segments = entry.split("/");
        assert.ok(!segments.includes("..") && !segments.includes("."), step.name + ": " + entry);
      }
    }
  }
});
