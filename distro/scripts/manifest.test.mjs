import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  branchFromFileName,
  loadManifest,
  patchesAtCommit,
  patchFileName,
  readPatchFiles,
} from "./manifest.mjs";
import { renderGenerated } from "./patches-doc.mjs";

const distro = fileURLToPath(new URL("..", import.meta.url));

function fixture(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nucleo-manifest-"));
  try {
    run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("a branch and its patch file name map to each other", () => {
  assert.equal(patchFileName("nucleo/agent-db-growth"), "nucleo__agent-db-growth.json");
  assert.equal(branchFromFileName("nucleo__agent-db-growth.json"), "nucleo/agent-db-growth");
  assert.equal(branchFromFileName("README.md"), null);
});

test("patches are ordered oldest carried first, then by name", () => {
  fixture((root) => {
    const dir = path.join(root, "patches");
    fs.mkdirSync(dir);
    for (const [branch, carriedSince] of [
      ["nucleo/b", "2026-10-18"],
      ["fix/z", "2026-09-01"],
      ["nucleo/a", "2026-10-18"],
    ]) {
      fs.writeFileSync(
        path.join(dir, patchFileName(branch)),
        JSON.stringify({ branch, carriedSince }),
      );
    }
    assert.deepEqual(
      readPatchFiles(dir).map((p) => p.branch),
      ["fix/z", "nucleo/a", "nucleo/b"],
    );
  });
});

test("the manifest refuses an inline patch list so there is one copy", () => {
  fixture((root) => {
    const file = path.join(root, "nucleo.json");
    fs.writeFileSync(file, JSON.stringify({ patches: [{ branch: "x" }] }));
    assert.throws(() => loadManifest(file), /one file under patches\//);
  });
});

test("a release made before the split is read from its inline list", () => {
  const show = () => assert.fail("an inline list needs no patch files");
  const old = patchesAtCommit({
    manifestText: JSON.stringify({ pinnedTag: "v1", patches: [{ n: 3, branch: "fix/a" }] }),
    list: show,
    show,
  });
  assert.deepEqual(old.patches, [{ n: 3, branch: "fix/a" }]);
  const files = {
    "distro/patches/fix__b.json": JSON.stringify({ branch: "fix/b", carriedSince: "2026-02-01" }),
    "distro/patches/fix__a.json": JSON.stringify({ branch: "fix/a", carriedSince: "2026-03-01" }),
  };
  const split = patchesAtCommit({
    manifestText: JSON.stringify({ pinnedTag: "v2" }),
    list: () => ["fix__a.json", "fix__b.json"],
    show: (p) => files[p] ?? null,
  });
  assert.deepEqual(
    split.patches.map((p) => p.branch),
    ["fix/b", "fix/a"],
  );
});

test("the shipped patch files validate and PATCHES.md matches them", () => {
  const r = spawnSync(process.execPath, ["scripts/validate-manifest.mjs"], {
    cwd: distro,
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("the generated table names where each patch stands upstream", () => {
  const text = renderGenerated({
    patches: [
      { branch: "fix/u", carriedSince: "2026-01-01", pr: 5, prRepo: "upstream", subject: "u" },
      { branch: "fix/f", carriedSince: "2026-01-02", pr: 6, prRepo: "fork", subject: "f" },
      { branch: "fix/i", carriedSince: "2026-01-03", pr: null, issue: 7, subject: "i" },
      { branch: "fix/o", carriedSince: "2026-01-04", pr: null, subject: "o" },
    ],
    retired: [{ branch: "fix/r", subject: "r", retiredOn: "v1", reason: "upstream has it" }],
  });
  assert.match(text, /\| #5 +\| `fix\/u`/);
  assert.match(text, /\| fork #6 +\| `fix\/f`/);
  assert.match(text, /\| ours, fork issue #7 \| `fix\/i`/);
  assert.match(text, /\| ours +\| `fix\/o`/);
  assert.match(text, /## Retired when the pin moved to v1/);
});

test("validation refuses a patch file that breaks the rules", () => {
  fixture((root) => {
    fs.cpSync(distro, root, {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}docs${path.sep}proof`),
    });
    const write = (name, body) =>
      fs.writeFileSync(path.join(root, "patches", name), JSON.stringify(body));
    write("fix__bad.json", {
      n: 9,
      branch: "fix/bad",
      carriedSince: "2026-13-01",
      pr: 12,
      subject: "bad",
      featureOrFix: "bad",
      tests: [],
    });
    write("wrong-name.json", {
      branch: "fix/named",
      carriedSince: "2026-01-01",
      pr: null,
      subject: "named",
      featureOrFix: "named",
      tests: [],
    });
    const r = spawnSync(process.execPath, ["scripts/validate-manifest.mjs"], {
      cwd: root,
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /fix__bad\.json: unknown key "n"/);
    assert.match(r.stdout, /fix__bad\.json: carriedSince must be/);
    assert.match(
      r.stdout,
      /fix__bad\.json: prRepo must be "upstream" or "fork" whenever pr is set/,
    );
    assert.match(r.stdout, /wrong-name\.json: must be named fix__named\.json/);
  });
});
