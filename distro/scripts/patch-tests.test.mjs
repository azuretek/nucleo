import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { patchFileName } from "./manifest.mjs";

const runner = fileURLToPath(new URL("./patch-tests.mjs", import.meta.url));

// Writes a fixture manifest the way the repository keeps one: shared values in the manifest file and
// each patch in a file of its own beside it, dated a day apart so they keep the order listed here.
function writeManifest(manifestPath, { patches = [], ...rest }) {
  fs.writeFileSync(manifestPath, JSON.stringify(rest));
  const dir = path.join(path.dirname(manifestPath), "patches");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const [i, patch] of patches.entries()) {
    const carriedSince = "2026-01-" + String(i + 1).padStart(2, "0");
    fs.writeFileSync(
      path.join(dir, patchFileName(patch.branch)),
      JSON.stringify({ carriedSince, ...patch }),
    );
  }
}

// A stand-in for pnpm that records how the gate invoked bare Vitest.
function fakePnpm(root, { fail = false } = {}) {
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const pnpm = path.join(bin, "pnpm");
  fs.writeFileSync(
    pnpm,
    '#!/bin/sh\necho "$* prebuilt=${OPENCLAW_E2E_USE_PREBUILT_DIST:-none}" >> pnpm-runs\n' +
      (fail ? 'echo "a listed test failed"\nexit 1\n' : ""),
  );
  fs.chmodSync(pnpm, 0o755);
  return bin;
}
test("manifest Node tests execute and propagate failures instead of claiming build coverage", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-node-route-"));
  try {
    fs.mkdirSync(path.join(root, "distro/scripts"), { recursive: true });
    const file = "distro/scripts/proof.test.mjs";
    const manifest = path.join(root, "manifest.json");
    writeManifest(manifest, {
      patches: [{ branch: "fixture", featureOrFix: "fixture", tests: [file] }],
    });
    const env = { ...process.env, NUCLEO_MANIFEST: manifest };
    delete env.NODE_TEST_CONTEXT;
    const run = () =>
      spawnSync(process.execPath, [runner, root, "fixture"], {
        encoding: "utf8",
        timeout: 15_000,
        env,
      });
    fs.writeFileSync(
      path.join(root, file),
      'import fs from "node:fs"; fs.writeFileSync("executed", "yes");',
    );
    const green = run();
    assert.equal(green.status, 0, green.stdout + green.stderr);
    assert.equal(fs.readFileSync(path.join(root, "executed"), "utf8"), "yes");
    assert.match(green.stdout, /held=1 of 1/);
    fs.writeFileSync(path.join(root, file), 'throw new Error("behavior regressed");');
    const red = run();
    assert.equal(red.status, 1, red.stdout + red.stderr);
    assert.match(red.stdout, /behavior regressed/);
    fs.writeFileSync(path.join(root, file), "");
    writeManifest(manifest, {
      patches: [
        {
          branch: "fixture",
          featureOrFix: "fixture",
          tests: [file, "distro/scripts/missing.test.mjs"],
        },
      ],
    });
    const missing = run();
    assert.equal(missing.status, 1, missing.stdout + missing.stderr);
    assert.match(missing.stdout, /declared tests are absent/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an opted-in patch runs through the checkout's own test runner and propagates its failures", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-repo-runner-"));
  try {
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    const file = "src/proof.test.ts";
    const config = "src/tsconfig.proof.json";
    fs.writeFileSync(path.join(root, file), "");
    fs.writeFileSync(path.join(root, config), "{}");
    const manifest = path.join(root, "manifest.json");
    writeManifest(manifest, {
      patches: [
        {
          branch: "fixture",
          featureOrFix: "fixture",
          runner: "repo",
          tests: [file, config],
        },
      ],
    });
    fs.writeFileSync(path.join(root, "scripts/tsx.mjs"), 'globalThis.__repoLoader = "tsx";');
    fs.writeFileSync(
      path.join(root, "scripts/test-projects.mts"),
      [
        'import fs from "node:fs";',
        'fs.writeFileSync("runner-args.json", JSON.stringify({ loader: globalThis.__repoLoader, args: process.argv.slice(2) }));',
        'if (fs.existsSync("fail")) { console.log("listed test failed"); process.exit(1); }',
      ].join("\n"),
    );
    const env = { ...process.env, NUCLEO_MANIFEST: manifest };
    delete env.NODE_TEST_CONTEXT;
    const run = () =>
      spawnSync(process.execPath, [runner, root, "fixture"], {
        encoding: "utf8",
        timeout: 15_000,
        env,
      });
    const green = run();
    assert.equal(green.status, 0, green.stdout + green.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "runner-args.json"), "utf8")), {
      loader: "tsx",
      args: [file],
    });
    assert.match(green.stdout, /held=1 of 1/);
    fs.writeFileSync(path.join(root, "fail"), "");
    const red = run();
    assert.equal(red.status, 1, red.stdout + red.stderr);
    assert.match(red.stdout, /listed test failed/);
    fs.rmSync(path.join(root, "scripts/test-projects.mts"));
    const absent = run();
    assert.equal(absent.status, 1, absent.stdout + absent.stderr);
    assert.match(absent.stdout, /no repository test runner/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the E2E runtime is prepared once and the opted-in patches share one runner start", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-e2e-once-"));
  try {
    for (const dir of ["scripts", "src", "test/vitest"]) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    const e2e = ["src/one.e2e.test.ts", "src/two.e2e.test.ts"];
    for (const file of [...e2e, "src/plain.test.ts", "src/bare.e2e.test.ts"]) {
      fs.writeFileSync(path.join(root, file), "");
    }
    const manifest = path.join(root, "manifest.json");
    writeManifest(manifest, {
      patches: [
        { branch: "one", featureOrFix: "one", runner: "repo", tests: [e2e[0]] },
        { branch: "two", featureOrFix: "two", runner: "repo", tests: [e2e[1]] },
        {
          branch: "plain",
          featureOrFix: "plain",
          runner: "repo",
          tests: ["src/plain.test.ts"],
        },
        { branch: "bare", featureOrFix: "bare", tests: ["src/bare.e2e.test.ts"] },
      ],
    });
    fs.writeFileSync(path.join(root, "scripts/tsx.mjs"), "");
    fs.writeFileSync(
      path.join(root, "test/vitest/vitest.e2e.global-setup.ts"),
      [
        'import fs from "node:fs";',
        "export default async function setup() {",
        '  fs.appendFileSync("setup-runs", "x");',
        '  if (fs.existsSync("setup-fails")) throw new Error("setup failed");',
        "}",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(root, "scripts/test-projects.mts"),
      [
        'import fs from "node:fs";',
        'fs.appendFileSync("runner-runs", JSON.stringify({ args: process.argv.slice(2), prebuilt: process.env.OPENCLAW_E2E_USE_PREBUILT_DIST ?? null }) + "\\n");',
      ].join("\n"),
    );
    const bin = fakePnpm(root);
    const env = {
      ...process.env,
      NUCLEO_MANIFEST: manifest,
      PATH: bin + path.delimiter + process.env.PATH,
    };
    delete env.NODE_TEST_CONTEXT;
    delete env.OPENCLAW_E2E_USE_PREBUILT_DIST;
    const run = () =>
      spawnSync(process.execPath, [runner, root], { encoding: "utf8", timeout: 15_000, env });
    const green = run();
    assert.equal(green.status, 0, green.stdout + green.stderr);
    assert.match(green.stdout, /held=4 of 4/);
    assert.equal(
      fs.readFileSync(path.join(root, "pnpm-runs"), "utf8"),
      "exec node --js-base-64 node_modules/vitest/vitest.mjs run src/bare.e2e.test.ts prebuilt=none\n",
    );
    assert.equal(fs.readFileSync(path.join(root, "setup-runs"), "utf8"), "x");
    const runs = fs
      .readFileSync(path.join(root, "runner-runs"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(runs, [{ args: [...e2e, "src/plain.test.ts"], prebuilt: "1" }]);
    fs.writeFileSync(path.join(root, "setup-fails"), "");
    fs.rmSync(path.join(root, "runner-runs"));
    const red = run();
    assert.equal(red.status, 1, red.stdout + red.stderr);
    assert.match(red.stdout, /E2E runtime preparation failed/);
    assert.match(red.stdout, /held=2 of 4/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "runner-runs"), "utf8").trim()), {
      args: ["src/plain.test.ts"],
      prebuilt: null,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("real Gateway UI readers receive built assets before prebuilt admission", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-ui-prebuilt-"));
  try {
    for (const dir of ["scripts", "ui/src/e2e", "test/vitest"]) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    const file = "ui/src/e2e/chat-busy-controlled.real-gateway.e2e.test.ts";
    fs.writeFileSync(path.join(root, file), "");
    const manifest = path.join(root, "manifest.json");
    writeManifest(manifest, {
      patches: [{ branch: "ui", featureOrFix: "ui", runner: "repo", tests: [file] }],
    });
    fs.writeFileSync(path.join(root, "scripts/tsx.mjs"), "");
    fs.writeFileSync(
      path.join(root, "test/vitest/vitest.e2e.global-setup.ts"),
      "export default async function setup() {}",
    );
    fs.writeFileSync(
      path.join(root, "scripts/ui.js"),
      [
        'const fs = require("node:fs");',
        'fs.appendFileSync("ui-build-runs", JSON.stringify(process.argv.slice(2)) + "\\n");',
        'if (fs.existsSync("ui-build-fails")) process.exit(23);',
        'fs.mkdirSync("dist/control-ui", { recursive: true });',
        'fs.writeFileSync("dist/control-ui/index.html", "built");',
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(root, "scripts/test-projects.mts"),
      [
        'import fs from "node:fs";',
        'fs.appendFileSync("reader-runs", "x");',
        'if (!fs.existsSync("dist/control-ui/index.html")) throw new Error("UI assets missing");',
        'if (process.env.OPENCLAW_E2E_USE_PREBUILT_DIST !== "1") throw new Error("runtime not prepared");',
      ].join("\n"),
    );
    const env = { ...process.env, NUCLEO_MANIFEST: manifest };
    delete env.NODE_TEST_CONTEXT;
    delete env.OPENCLAW_E2E_USE_PREBUILT_DIST;
    const run = () =>
      spawnSync(process.execPath, [runner, root], { encoding: "utf8", timeout: 15_000, env });
    const green = run();
    assert.equal(green.status, 0, green.stdout + green.stderr);
    assert.equal(fs.readFileSync(path.join(root, "ui-build-runs"), "utf8"), '["build"]\n');
    assert.equal(fs.readFileSync(path.join(root, "reader-runs"), "utf8"), "x");
    fs.writeFileSync(path.join(root, "ui-build-fails"), "");
    const red = run();
    assert.equal(red.status, 1, red.stdout + red.stderr);
    assert.match(red.stdout, /Control UI preparation failed/);
    assert.equal(fs.readFileSync(path.join(root, "reader-runs"), "utf8"), "x");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a patch without a runner keeps bare Vitest and never touches the repository runner", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-bare-default-"));
  try {
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    const files = ["src/proof.test.ts", "src/tsconfig.proof.json"];
    for (const file of files) {
      fs.writeFileSync(path.join(root, file), "");
    }
    const manifest = path.join(root, "manifest.json");
    writeManifest(manifest, { patches: [{ branch: "bare", featureOrFix: "bare", tests: files }] });
    const bin = fakePnpm(root);
    const env = {
      ...process.env,
      NUCLEO_MANIFEST: manifest,
      PATH: bin + path.delimiter + process.env.PATH,
    };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, [runner, root], {
      encoding: "utf8",
      timeout: 15_000,
      env,
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /held=1 of 1/);
    assert.equal(
      fs.readFileSync(path.join(root, "pnpm-runs"), "utf8"),
      "exec node --js-base-64 node_modules/vitest/vitest.mjs run " +
        files.join(" ") +
        " prebuilt=none\n",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Two bare-Vitest patches that share a test file, each with one file of its own.
function sharedFixture(root) {
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  for (const file of ["src/one.test.ts", "src/shared.test.ts", "src/two.test.ts"]) {
    fs.writeFileSync(path.join(root, file), "");
  }
  const manifest = path.join(root, "manifest.json");
  writeManifest(manifest, {
    patches: [
      {
        branch: "one",
        featureOrFix: "one",
        tests: ["src/one.test.ts", "src/shared.test.ts"],
      },
      {
        branch: "two",
        featureOrFix: "two",
        tests: ["src/shared.test.ts", "src/two.test.ts"],
      },
    ],
  });
  return manifest;
}

test("bare-Vitest patches share one start and run each listed file once", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-shared-start-"));
  try {
    const manifest = sharedFixture(root);
    const bin = fakePnpm(root);
    const env = {
      ...process.env,
      NUCLEO_MANIFEST: manifest,
      PATH: bin + path.delimiter + process.env.PATH,
    };
    delete env.NODE_TEST_CONTEXT;
    delete env.OPENCLAW_E2E_USE_PREBUILT_DIST;
    const r = spawnSync(process.execPath, [runner, root], {
      encoding: "utf8",
      timeout: 15_000,
      env,
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /one run of 3 unique files for 2 patches/);
    assert.match(r.stdout, /held=2 of 2/);
    assert.equal(
      fs.readFileSync(path.join(root, "pnpm-runs"), "utf8"),
      "exec node --js-base-64 node_modules/vitest/vitest.mjs run src/one.test.ts src/shared.test.ts src/two.test.ts prebuilt=none\n",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a red shared run fails every patch it carries and is never rerun in subsets", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-shared-red-"));
  try {
    const manifest = sharedFixture(root);
    const bin = fakePnpm(root, { fail: true });
    const env = {
      ...process.env,
      NUCLEO_MANIFEST: manifest,
      PATH: bin + path.delimiter + process.env.PATH,
    };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, [runner, root], {
      encoding: "utf8",
      timeout: 15_000,
      env,
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /a listed test failed/);
    assert.match(r.stdout, /held=0 of 2/);
    assert.match(
      r.stdout,
      /not satisfied: one \(shared bare Vitest run\), two \(shared bare Vitest run\)/,
    );
    assert.equal(
      fs.readFileSync(path.join(root, "pnpm-runs"), "utf8").trim().split("\n").length,
      1,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// One repository-runner E2E file, two plain repository-runner files, three bare files, one Node test.
function partsFixture(root) {
  for (const dir of ["scripts", "src", "test/vitest", "distro/scripts"]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  const files = {
    e2e: "src/one.e2e.test.ts",
    repo: ["src/r1.test.ts", "src/r2.test.ts"],
    bare: ["src/b1.test.ts", "src/b2.test.ts", "src/b3.test.ts"],
    node: "distro/scripts/proof.test.mjs",
  };
  for (const file of [files.e2e, ...files.repo, ...files.bare]) {
    fs.writeFileSync(path.join(root, file), "");
  }
  fs.writeFileSync(
    path.join(root, files.node),
    'import fs from "node:fs"; fs.appendFileSync("node-runs", "x");',
  );
  const manifest = path.join(root, "manifest.json");
  writeManifest(manifest, {
    patches: [
      {
        branch: "split",
        featureOrFix: "split",
        runner: "repo",
        tests: [files.e2e, files.repo[0]],
      },
      { branch: "plain", featureOrFix: "plain", runner: "repo", tests: [files.repo[1]] },
      { branch: "bare", featureOrFix: "bare", tests: files.bare },
      { branch: "node", featureOrFix: "node", tests: [files.node] },
    ],
  });
  fs.writeFileSync(path.join(root, "scripts/tsx.mjs"), "");
  fs.writeFileSync(
    path.join(root, "test/vitest/vitest.e2e.global-setup.ts"),
    'import fs from "node:fs"; export default async function setup() { fs.appendFileSync("setup-runs", "x"); }',
  );
  fs.writeFileSync(
    path.join(root, "scripts/test-projects.mts"),
    [
      'import fs from "node:fs";',
      'fs.appendFileSync("runner-runs", JSON.stringify({ args: process.argv.slice(2), prebuilt: process.env.OPENCLAW_E2E_USE_PREBUILT_DIST ?? null }) + "\\n");',
      'if (process.argv.slice(2).some((f) => fs.existsSync(f + ".fails"))) { console.log("a sliced test failed"); process.exit(1); }',
    ].join("\n"),
  );
  return { manifest, files };
}

test("the parts run every file exactly once between them, and only the E2E part prepares", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-parts-"));
  try {
    const { manifest, files } = partsFixture(root);
    const bin = fakePnpm(root);
    const run = (part) => {
      const env = {
        ...process.env,
        NUCLEO_MANIFEST: manifest,
        PATH: bin + path.delimiter + process.env.PATH,
        NUCLEO_TEST_PART: part,
      };
      delete env.NODE_TEST_CONTEXT;
      delete env.OPENCLAW_E2E_USE_PREBUILT_DIST;
      return spawnSync(process.execPath, [runner, root], {
        encoding: "utf8",
        timeout: 15_000,
        env,
      });
    };
    const parts = ["node,vitest:1/2", "vitest:2/2", "repo:1/2", "repo:2/2", "e2e"];
    const results = {};
    for (const part of parts) {
      const setupBefore = fs.existsSync(path.join(root, "setup-runs"));
      results[part] = run(part);
      assert.equal(
        results[part].status,
        0,
        part + "\n" + results[part].stdout + results[part].stderr,
      );
      // Only the part that runs an E2E file pays for the E2E runtime.
      const prepared = fs.existsSync(path.join(root, "setup-runs")) !== setupBefore;
      assert.equal(prepared, part === "e2e", part);
    }
    assert.equal(fs.readFileSync(path.join(root, "setup-runs"), "utf8"), "x");
    assert.equal(fs.readFileSync(path.join(root, "node-runs"), "utf8"), "x");
    const bare = fs
      .readFileSync(path.join(root, "pnpm-runs"), "utf8")
      .trim()
      .split("\n")
      .flatMap((line) => {
        const words = line.replace(/ prebuilt=.*$/, "").split(" ");
        return words.slice(words.indexOf("run") + 1);
      });
    assert.deepEqual(bare.sort(), [...files.bare].sort());
    const repoRuns = fs
      .readFileSync(path.join(root, "runner-runs"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(repoRuns.flatMap((r) => r.args).sort(), [files.e2e, ...files.repo].sort());
    // The E2E file runs on the prepared runtime; the plain slices run as `pnpm test` would.
    for (const r of repoRuns) {
      assert.equal(r.prebuilt, r.args.includes(files.e2e) ? "1" : null, JSON.stringify(r));
    }
    assert.match(results["e2e"].stdout, /held=1 of 1 in part e2e/);
    assert.match(results["node,vitest:1/2"].stdout, /held=2 of 2 in part node,vitest:1\/2/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a patch split across parts goes red in the part whose share fails", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-parts-red-"));
  try {
    const { manifest, files } = partsFixture(root);
    fs.writeFileSync(path.join(root, files.repo[0] + ".fails"), "");
    const env = { ...process.env, NUCLEO_MANIFEST: manifest, NUCLEO_TEST_PART: "repo" };
    delete env.NODE_TEST_CONTEXT;
    const red = spawnSync(process.execPath, [runner, root], {
      encoding: "utf8",
      timeout: 15_000,
      env,
    });
    assert.equal(red.status, 1, red.stdout + red.stderr);
    assert.match(red.stdout, /a sliced test failed/);
    assert.match(red.stdout, /not satisfied: split \(shared repository runner 1\/1 run\), plain/);
    const unknown = spawnSync(process.execPath, [runner, root], {
      encoding: "utf8",
      timeout: 15_000,
      env: { ...env, NUCLEO_TEST_PART: "lint" },
    });
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /unknown tests part selector/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("E2E preparation builds the runtime graph without declarations and keeps the AI package's", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-e2e-js-only-"));
  try {
    for (const dir of ["scripts/lib", "src", "test/vitest"]) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    const file = "src/one.e2e.test.ts";
    fs.writeFileSync(path.join(root, file), "");
    const manifest = path.join(root, "manifest.json");
    writeManifest(manifest, {
      patches: [{ branch: "one", featureOrFix: "one", runner: "repo", tests: [file] }],
    });
    fs.writeFileSync(path.join(root, "scripts/tsx.mjs"), "");
    fs.writeFileSync(
      path.join(root, "test/vitest/vitest.e2e.global-setup.ts"),
      'export default async function setup() { throw new Error("the plain setup ran"); }',
    );
    // Upstream's list: the runtime graph asks for declarations, then the AI package build.
    fs.writeFileSync(
      path.join(root, "scripts/lib/vitest-build-prerequisites.mts"),
      [
        "export async function runE2eGlobalSetup(runCommand, env) {",
        "  const commands = [",
        "    [['scripts/prepare-vitest-runtime.mjs'], { ...env, OPENCLAW_BUILD_PRIVATE_QA: '1', OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: '0' }],",
        "    [['scripts/ai-build.mjs'], env],",
        "  ];",
        "  for (const [args, commandEnv] of commands) {",
        "    if ((await runCommand(args, commandEnv)) !== 0) throw new Error('E2E setup command failed');",
        "  }",
        "}",
      ].join("\n"),
    );
    for (const name of ["prepare-vitest-runtime.mjs", "ai-build.mjs"]) {
      fs.writeFileSync(
        path.join(root, "scripts", name),
        'import fs from "node:fs"; fs.appendFileSync("prep-runs", JSON.stringify({ name: ' +
          JSON.stringify(name) +
          ', dts: process.env.OPENCLAW_RUN_NODE_SKIP_DTS_BUILD ?? null, qa: process.env.OPENCLAW_BUILD_PRIVATE_QA ?? null }) + "\\n");',
      );
    }
    fs.writeFileSync(
      path.join(root, "scripts/test-projects.mts"),
      'import fs from "node:fs"; fs.writeFileSync("runner-prebuilt", process.env.OPENCLAW_E2E_USE_PREBUILT_DIST ?? "none");',
    );
    const env = { ...process.env, NUCLEO_MANIFEST: manifest, NUCLEO_TEST_PART: "e2e" };
    delete env.NODE_TEST_CONTEXT;
    delete env.OPENCLAW_E2E_USE_PREBUILT_DIST;
    delete env.OPENCLAW_RUN_NODE_SKIP_DTS_BUILD;
    const r = spawnSync(process.execPath, [runner, root], {
      encoding: "utf8",
      timeout: 15_000,
      env,
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /E2E runtime preparation: rc=0 in \d+s/);
    const runs = fs
      .readFileSync(path.join(root, "prep-runs"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(runs, [
      { name: "prepare-vitest-runtime.mjs", dts: "1", qa: "1" },
      { name: "ai-build.mjs", dts: null, qa: null },
    ]);
    assert.equal(fs.readFileSync(path.join(root, "runner-prebuilt"), "utf8"), "1");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("--list resolves every patch's tests and starts no runner", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-list-"));
  try {
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src/present.test.ts"), "");
    const manifest = path.join(root, "manifest.json");
    writeManifest(manifest, {
      patches: [
        { branch: "fix/present", featureOrFix: "present", tests: ["src/present.test.ts"] },
        { branch: "fix/absent", featureOrFix: "absent", tests: ["src/absent.test.ts"] },
      ],
    });
    const env = {
      ...process.env,
      NUCLEO_MANIFEST: manifest,
      PATH: fakePnpm(root) + ":" + process.env.PATH,
    };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, [runner, root, "--list"], {
      cwd: root,
      encoding: "utf8",
      timeout: 15_000,
      env,
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /fix\/present\s+LIST\s+bare Vitest/);
    assert.match(r.stdout, /listed=1 of 2; not resolvable: fix\/absent \(tests absent\)/);
    assert.equal(fs.existsSync(path.join(root, "pnpm-runs")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
