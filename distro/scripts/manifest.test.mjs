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
import * as patchesDoc from "./patches-doc.mjs";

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

test("the shipped manifest and patch files validate", () => {
  const r = spawnSync(process.execPath, ["scripts/validate-manifest.mjs"], {
    cwd: distro,
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

// CI runs the check from distro/, and a person runs it from the repository root the way every other
// script is run, so both have to read the same files and give the same answer (azuretek/nucleo#584).
test("the manifest check gives the same answer from the repository root as from distro/", () => {
  const script = path.join(distro, "scripts", "validate-manifest.mjs");
  const from = (cwd) =>
    spawnSync(process.execPath, [script], { cwd, encoding: "utf8", timeout: 60_000 });
  const inDistro = from(distro);
  const atRoot = from(path.join(distro, ".."));
  assert.equal(inDistro.status, 0, inDistro.stdout + inDistro.stderr);
  assert.equal(atRoot.status, 0, atRoot.stdout + atRoot.stderr);
  assert.match(atRoot.stdout, /manifest ok/);
  assert.equal(atRoot.stdout, inDistro.stdout);
});

test("the generated table names where each patch stands upstream", () => {
  const text = patchesDoc.renderTables({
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

test("validation refuses an upstream triage that is malformed or points at no carried patch", () => {
  fixture((root) => {
    fs.cpSync(distro, root, {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}docs${path.sep}proof`),
    });
    const write = (name, body) =>
      fs.writeFileSync(path.join(root, "patches", name), JSON.stringify(body));
    write("fix__triaged.json", {
      branch: "fix/triaged",
      carriedSince: "2026-01-01",
      pr: null,
      subject: "triaged",
      featureOrFix: "triaged",
      tests: [],
      upstream: { disposition: "maybe", order: 1.5, after: ["fix/nowhere"], extra: 1 },
    });
    write("fix__kept.json", {
      branch: "fix/kept",
      carriedSince: "2026-01-01",
      pr: null,
      subject: "kept",
      featureOrFix: "kept",
      tests: [],
      upstream: { disposition: "distro-only", reason: "ours", order: 3 },
    });
    const r = spawnSync(process.execPath, ["scripts/validate-manifest.mjs"], {
      cwd: root,
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /fix__triaged\.json: upstream has unknown key "extra"/);
    assert.match(r.stdout, /fix__triaged\.json: upstream\.disposition must be/);
    assert.match(r.stdout, /fix__triaged\.json: upstream\.reason is required/);
    assert.match(r.stdout, /fix__triaged\.json: upstream\.order must be a whole number/);
    assert.match(r.stdout, /fix__triaged\.json: upstream\.after names fix\/nowhere/);
    assert.match(r.stdout, /fix__kept\.json: a distro-only patch takes no order or after/);
  });
});

// A copy of distro/ to change, without the proof directory, which no check reads.
function distroCopy(run) {
  fixture((root) => {
    fs.cpSync(distro, root, {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}docs${path.sep}proof`),
    });
    run(root);
  });
}

const validate = (cwd) =>
  spawnSync(process.execPath, ["scripts/validate-manifest.mjs"], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
  });

// Two patch pull requests each add their own file and nothing else, so neither can conflict with the
// other: no file both of them must edit, generated or not, may stand between a patch file and a green.
test("a new patch file alone validates, with no shared file to regenerate", () => {
  distroCopy((root) => {
    fs.writeFileSync(
      path.join(root, "patches", "fix__brand-new.json"),
      JSON.stringify({
        branch: "fix/brand-new",
        carriedSince: "2099-01-01",
        pr: null,
        subject: "a patch nothing else names",
        featureOrFix: "proves a patch pull request touches only its own file",
        tests: [],
      }),
    );
    const r = validate(root);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /manifest ok/);
  });
});

test("validation refuses PATCHES.md once a generated patch table is committed in it again", () => {
  distroCopy((root) => {
    const manifest = loadManifest(path.join(root, "nucleo.json"));
    const doc = path.join(root, "docs", "PATCHES.md");
    fs.appendFileSync(doc, "\n" + patchesDoc.renderTables(manifest) + "\n");
    const r = validate(root);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /docs\/PATCHES\.md must not carry the patch table/);
  });
});

test("the site's change list is rendered from the patch files, carried and retired", () => {
  const text = patchesDoc.renderSiteChanges({
    patches: [
      {
        branch: "fix/u",
        carriedSince: "2026-01-01",
        pr: 5,
        prRepo: "upstream",
        subject: "upstream one",
      },
      { branch: "fix/f", carriedSince: "2026-01-02", pr: 6, prRepo: "fork", subject: "fork one" },
      { branch: "fix/o", carriedSince: "2026-01-04", pr: null, subject: "ours" },
    ],
    retired: [{ branch: "fix/r", subject: "gone", retiredOn: "v1", reason: "upstream has it" }],
  });
  assert.match(
    text,
    /\| Upstream one \| \[#5\]\(https:\/\/github\.com\/openclaw\/openclaw\/pull\/5\) \| 2026-01-01 \|/,
  );
  assert.match(
    text,
    /\| Fork one \| \[fork #6\]\(https:\/\/github\.com\/azuretek\/nucleo\/pull\/6\) \| 2026-01-02 \|/,
  );
  assert.match(text, /\| Ours \| ours \| 2026-01-04 \|/);
  assert.match(text, /^3 changes\./mu);
  assert.match(text, /Retired when the pin moved to v1/);
  assert.match(text, /\| Gone \| upstream has it \|/);
});

test("the patch tables are the same however often they are rendered, and follow carried order", () => {
  const manifest = loadManifest(path.join(distro, "nucleo.json"));
  const once = patchesDoc.renderTables(manifest);
  assert.equal(patchesDoc.renderTables(loadManifest(path.join(distro, "nucleo.json"))), once);
  const rows = once
    .split("## Retired")[0]
    .split("\n")
    .filter((l) => l.startsWith("| "))
    .slice(2);
  assert.equal(rows.length, manifest.patches.length);
  manifest.patches.forEach((p, i) => assert.ok(rows[i].includes("`" + p.branch + "`"), rows[i]));
});
