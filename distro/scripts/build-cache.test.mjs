import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// Runs the image build against a fake docker and returns the argv it was given.
function buildArgv(manifestImage) {
  const root = mkdtempSync(path.join(os.tmpdir(), "nucleo-build-cache-"));
  try {
    const checkout = path.join(root, "checkout");
    const tooling = path.join(root, "tooling");
    const bin = path.join(root, "bin");
    for (const dir of [checkout, tooling, bin]) mkdirSync(dir);
    cpSync(new URL(".", import.meta.url), path.join(tooling, "scripts"), { recursive: true });
    const git = (...args) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    writeFileSync(path.join(checkout, "Dockerfile"), "FROM scratch\n");
    git("add", ".");
    git("commit", "-qm", "test: pin");
    const logs = path.join(root, "logs");
    const manifest = {
      checkout,
      logs,
      version: "0.0.1",
      pinnedTag: "v1.2.3",
      pinnedCommit: git("rev-parse", "HEAD"),
      distroBranch: "main",
      fork: { repo: "example/fork", remote: "origin" },
      image: {
        devTagScheme: "<version>-dev.<build>",
        releaseTagScheme: "<version>",
        ...manifestImage,
      },
    };
    writeFileSync(path.join(tooling, "nucleo.json"), JSON.stringify(manifest));
    writeFileSync(path.join(tooling, "nucleo.local.json"), JSON.stringify({ checkout, logs }));
    const argvFile = path.join(root, "docker-argv");
    writeFileSync(
      path.join(bin, "docker"),
      '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done > "' + argvFile + '"\n',
    );
    chmodSync(path.join(bin, "docker"), 0o755);
    const env = {
      ...process.env,
      PATH: bin + path.delimiter + process.env.PATH,
      NUCLEO_IMAGE_REGISTRY: "registry.example/owner",
      NUCLEO_BUILD_NUMBER: "7",
    };
    delete env.GITHUB_ACTIONS;
    const result = spawnSync(
      process.execPath,
      [path.join(tooling, "scripts/nucleo.mjs"), "build"],
      {
        encoding: "utf8",
        timeout: 30_000,
        env,
      },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return readFileSync(argvFile, "utf8").trim().split("\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const valuesOf = (argv, flag) => argv.flatMap((a, i) => (argv[i - 1] === flag ? [a] : []));

test("the image build keeps its layer cache in the registry, not the Actions cache", () => {
  const argv = buildArgv({ name: "gateway", buildCache: "gateway-cache:main" });
  const ref = "registry.example/owner/gateway-cache:main";
  assert.deepEqual(valuesOf(argv, "--cache-from"), ["type=registry,ref=" + ref]);
  const to = valuesOf(argv, "--cache-to");
  assert.equal(to.length, 1, argv.join(" "));
  const attrs = Object.fromEntries(to[0].split(",").map((kv) => kv.split("=")));
  assert.equal(attrs.type, "registry");
  assert.equal(attrs.ref, ref);
  // Every stage, so the dependency install layers (which the final image never holds) are reused.
  assert.equal(attrs.mode, "max");
  assert.equal(attrs["image-manifest"], "true");
  assert.equal(attrs.compression, "zstd");
  assert.ok(!argv.some((a) => a.includes("type=gha")), argv.join(" "));
  assert.ok(argv.includes("registry.example/owner/gateway:0.0.1-dev.7"), argv.join(" "));
});

test("the image names this fork in its OCI labels, over the upstream ones", () => {
  const argv = buildArgv({
    name: "gateway",
    buildCache: "gateway-cache:main",
    labels: {
      title: "Product",
      description: "Product gateway image",
      url: "https://product.example",
      documentation: "https://product.example/docs",
    },
  });
  const labels = Object.fromEntries(
    valuesOf(argv, "--label").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  const oci = "org.opencontainers.image.";
  assert.equal(labels[oci + "title"], "Product");
  assert.equal(labels[oci + "description"], "Product gateway image");
  assert.equal(labels[oci + "url"], "https://product.example");
  assert.equal(labels[oci + "documentation"], "https://product.example/docs");
  // Derived from fork.repo, so the repository is written once.
  assert.equal(labels[oci + "source"], "https://github.com/example/fork");
  // The build labels it already set are still there.
  assert.equal(labels[oci + "version"], "0.0.1-dev.7");
  assert.equal(labels["nucleo.pin"], "v1.2.3");
  // The build context stays the last argument, after every label.
  assert.equal(argv.at(-1).endsWith("checkout"), true, argv.at(-1));
});

test("the build job skips the work a discarded runner does not need", () => {
  const workflow = readFileSync(
    new URL("../../.github/workflows/distro.yml", import.meta.url),
    "utf8",
  );
  const job = workflow.slice(workflow.indexOf("\n  build:\n"), workflow.indexOf("\n  release:\n"));
  assert.ok(job.length > 100, "build job not found");
  // The Actions cache service is only needed by the gha cache backend.
  assert.doesNotMatch(job, /ghaction-github-runtime/);
  // Removing the builder at job end spent over a minute tearing down a runner that is discarded anyway.
  assert.match(
    job,
    /setup-buildx-action@[0-9a-f]+[^\n]*\n\s+with:\n(\s+#[^\n]*\n)*\s+cleanup: false\n/,
  );
  // Deleting preinstalled toolchains took 80 to 135 s; it runs only when the disk is actually short.
  const free = job.slice(job.indexOf("sudo rm -rf") - 600, job.indexOf("sudo rm -rf"));
  assert.match(free, /if \[ "\$avail" -lt [0-9]+ \]/);
});

test("the smoke test gates the release instead of lengthening the build job", () => {
  const workflow = readFileSync(
    new URL("../../.github/workflows/distro.yml", import.meta.url),
    "utf8",
  );
  const build = workflow.slice(
    workflow.indexOf("\n  build:\n"),
    workflow.indexOf("\n  release:\n"),
  );
  const release = workflow.slice(workflow.indexOf("\n  release:\n"));
  assert.doesNotMatch(build, /smoke test/);
  const smoke = release.indexOf("- name: smoke test the pushed image");
  const publish = release.indexOf("- name: publish the dev pre-release");
  assert.ok(
    smoke > 0 && publish > smoke,
    "the smoke test must run before the release is published",
  );
  assert.match(
    release,
    /docker run --rm --entrypoint node "\$image" \/app\/openclaw\.mjs --version/,
  );
  assert.match(
    release.slice(smoke, publish),
    /NUCLEO_BUILD_NUMBER: \$\{\{ needs\.build\.outputs\.build \}\}/,
  );
});
