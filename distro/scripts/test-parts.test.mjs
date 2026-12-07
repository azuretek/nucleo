import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkParts, parsePart, sliceFiles } from "./test-parts.mjs";

const cli = fileURLToPath(new URL("./test-parts.mjs", import.meta.url));

test("a part names its selectors and refuses anything else", () => {
  assert.deepEqual(parsePart("node,vitest:1/2"), {
    node: true,
    e2e: false,
    vitest: { k: 1, n: 2 },
    repo: null,
  });
  assert.deepEqual(parsePart("repo"), {
    node: false,
    e2e: false,
    vitest: null,
    repo: { k: 1, n: 1 },
  });
  for (const bad of ["lint", "e2e:1/2", "vitest:3/2", "vitest:0/2", "node,node", ""]) {
    assert.throws(() => parsePart(bad), undefined, bad);
  }
});

test("slices deal every file to exactly one part, once, in manifest order", () => {
  const files = ["c", "a", "b", "a", "d", "e"];
  const slices = [1, 2, 3].map((k) => sliceFiles(files, { k, n: 3 }));
  assert.deepEqual(slices, [["c", "d"], ["a", "e"], ["b"]]);
  assert.deepEqual(slices.flat().sort(), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(sliceFiles(files), ["c", "a", "b", "d", "e"]);
});

test("a part list that leaves work out or runs it twice is refused", () => {
  assert.deepEqual(
    checkParts(["node,vitest:1/2", "vitest:2/2", "repo:1/2", "repo:2/2", "e2e"]),
    [],
  );
  assert.deepEqual(checkParts(["node,vitest,repo,e2e"]), []);
  const cases = [
    [["vitest:1/2", "repo", "e2e", "node"], /vitest slices must be 1..2 once each/],
    [["vitest", "vitest", "repo", "e2e", "node"], /vitest slices must be 1..1 once each/],
    [
      ["vitest:1/2", "vitest:2/3", "vitest:3/3", "repo", "e2e", "node"],
      /vitest must be split one way/,
    ],
    [["vitest", "repo", "node"], /e2e must be in exactly one part, found 0/],
    [["vitest", "repo", "e2e", "node,e2e"], /e2e must be in exactly one part, found 2/],
    [["vitest", "e2e", "node"], /repo must be split one way, found none/],
    [[], /non-empty/],
  ];
  for (const [parts, why] of cases) {
    assert.match(checkParts(parts).join("\n"), why, JSON.stringify(parts));
  }
});

test("the matrix comes from the manifest and an incomplete list fails the workflow", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "test-parts-matrix-"));
  try {
    const manifest = path.join(root, "manifest.json");
    const env = { ...process.env, NUCLEO_MANIFEST: manifest };
    fs.writeFileSync(
      manifest,
      JSON.stringify({ testParts: ["node,vitest", "repo:1/2", "repo:2/2", "e2e"] }),
    );
    const ok = spawnSync(process.execPath, [cli, "--matrix"], { encoding: "utf8", env });
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout), ["node,vitest", "repo:1/2", "repo:2/2", "e2e"]);
    fs.writeFileSync(manifest, JSON.stringify({ testParts: ["node,vitest", "repo:1/2", "e2e"] }));
    const bad = spawnSync(process.execPath, [cli, "--matrix"], { encoding: "utf8", env });
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, "");
    assert.match(bad.stderr, /repo slices must be 1..2 once each/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the shipped manifest is a complete split", () => {
  const manifest = fileURLToPath(new URL("../nucleo.json", import.meta.url));
  assert.deepEqual(checkParts(JSON.parse(fs.readFileSync(manifest, "utf8")).testParts), []);
});
