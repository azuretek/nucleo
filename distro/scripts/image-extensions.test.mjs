import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  checkImage,
  checkPlan,
  expectedInImage,
  extensionIdsFromPaths,
  imagePluginIds,
  imageProblems,
  leftOutOfImage,
  patchedExtensionIds,
  planProblems,
} from "./image-extensions.mjs";

// A checkout with three plugins: "core" ships in upstream's image, "excluded" is left out by the root
// package's files list, and "external" by its own bundledDist: false. The pin commit holds them as
// upstream wrote them, and the commit after it is a carried patch to all three.
function fixtureTree() {
  const root = mkdtempSync(path.join(os.tmpdir(), "nucleo-image-ext-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const put = (rel, text) => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  put("package.json", JSON.stringify({ files: ["dist/", "!dist/extensions/excluded/**"] }));
  // The tree's own helper, as upstream ships it, so the check reads exclusions the same way.
  put(
    "scripts/lib/root-package-bundled-plugin-excludes.mjs",
    readFileSync(
      new URL("../../scripts/lib/root-package-bundled-plugin-excludes.mjs", import.meta.url),
      "utf8",
    ),
  );
  for (const id of ["core", "excluded", "external", "untouched"]) {
    put("extensions/" + id + "/openclaw.plugin.json", JSON.stringify({ id }));
    put(
      "extensions/" + id + "/package.json",
      JSON.stringify(id === "external" ? { openclaw: { build: { bundledDist: false } } } : {}),
    );
    put("extensions/" + id + "/index.ts", "export const v = 1;\n");
  }
  git("add", ".");
  git("commit", "-qm", "test: pin");
  const pin = git("rev-parse", "HEAD");
  for (const id of ["core", "excluded", "external"]) {
    put("extensions/" + id + "/index.ts", "export const v = 2;\n");
  }
  put("extensions/README.md", "not a plugin\n");
  git("add", ".");
  git("commit", "-qm", "fix: a carried patch");
  return { root, pin, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const fakeDocker =
  (stdout, status = 0) =>
  () => ({ status, stdout, stderr: "" });

test("a changed path names its plugin, and a file directly under extensions/ names none", () => {
  assert.deepEqual(
    extensionIdsFromPaths([
      "extensions/imessage/src/a.ts",
      "extensions/imessage/package.json",
      "extensions/lobster/index.ts",
      "extensions/README.md",
      "src/index.ts",
      "",
    ]),
    ["imessage", "lobster"],
  );
});

test("the patched plugins are the diff from the pin, and the ones upstream leaves out are found", async () => {
  const t = fixtureTree();
  try {
    const patched = patchedExtensionIds({ root: t.root, base: t.pin });
    assert.deepEqual(patched, ["core", "excluded", "external"]);
    assert.deepEqual(await leftOutOfImage({ root: t.root, ids: patched }), [
      "excluded",
      "external",
    ]);
  } finally {
    t.cleanup();
  }
});

test("a patched plugin upstream leaves out fails the plan until the image lists it", async () => {
  const t = fixtureTree();
  try {
    const writeManifest = (image) => ({ pinnedCommit: t.pin, image });
    const red = await checkPlan({ root: t.root, manifest: writeManifest({ extensions: [] }) });
    assert.equal(red.length, 2, red.join("\n"));
    assert.match(red[0], /extensions\/excluded is changed by a carried patch/);
    assert.match(red[1], /extensions\/external is changed by a carried patch/);
    const green = await checkPlan({
      root: t.root,
      manifest: writeManifest({
        extensions: ["excluded"],
        patchedNotShipped: [{ id: "external", reason: "the household does not run it" }],
      }),
    });
    assert.deepEqual(green, []);
  } finally {
    t.cleanup();
  }
});

test("an exemption needs a reason, a patch it still covers, and no listing beside it", () => {
  const base = { patched: ["a", "b"], leftOut: ["a", "b"] };
  assert.deepEqual(
    planProblems({
      ...base,
      image: { extensions: ["a"], patchedNotShipped: [{ id: "b", reason: "why" }] },
    }),
    [],
  );
  const problems = planProblems({
    ...base,
    image: {
      extensions: ["a"],
      patchedNotShipped: [
        { id: "a", reason: "both" },
        { id: "b", reason: " " },
        { id: "gone", reason: "no patch any more" },
      ],
    },
  });
  assert.deepEqual(problems, [
    "image.patchedNotShipped b needs the reason it does not ship",
    "a is in both image.extensions and image.patchedNotShipped; keep one",
    "image.patchedNotShipped lists gone, which no carried patch changes any more; remove it",
  ]);
});

test("a built image must carry every patched plugin the manifest does not exempt", async () => {
  const t = fixtureTree();
  try {
    const manifest = {
      pinnedCommit: t.pin,
      image: { extensions: ["excluded"], patchedNotShipped: [{ id: "external", reason: "why" }] },
    };
    // The image the iMessage patches went missing from: the plugin is listed but not built in.
    const red = checkImage({
      root: t.root,
      manifest,
      imageRef: "img:1",
      run: fakeDocker("core\nlobster\n"),
    });
    assert.deepEqual(red, [
      "extensions/excluded is changed by a carried patch but img:1 has no /app/dist/extensions/excluded/openclaw.plugin.json, so the patch did not ship",
    ]);
    const green = checkImage({
      root: t.root,
      manifest,
      imageRef: "img:2",
      run: fakeDocker("core\nexcluded\n"),
    });
    assert.deepEqual(green, []);
  } finally {
    t.cleanup();
  }
});

test("an image listing that fails or finds nothing is an error, not a pass or a list of every plugin", () => {
  assert.throws(
    () => imagePluginIds("img", fakeDocker("", 125)),
    /could not list the plugins in img/,
  );
  assert.throws(() => imagePluginIds("img", fakeDocker("\n")), /lists no plugins/);
  assert.deepEqual(imagePluginIds("img", fakeDocker("a\nb\n")), ["a", "b"]);
  assert.deepEqual(
    expectedInImage({ patched: ["a", "b"], image: { patchedNotShipped: [{ id: "b" }] } }),
    ["a"],
  );
  assert.deepEqual(imageProblems({ expected: ["a"], present: ["a"] }), []);
});

// The real tree: every plugin our carried patches change ships in the image or is exempted on
// purpose. Through 0.0.1-dev.193 this failed for imessage, which no image carried.
test("this tree's manifest ships every plugin the carried patches change", async () => {
  assert.deepEqual(await checkPlan(), []);
});
