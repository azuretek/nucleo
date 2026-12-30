#!/usr/bin/env node
// Every plugin a carried patch changes ships in the image, or the manifest says why it does not.
//
// Upstream publishes some plugins on their own and leaves them out of its image: the root package.json
// excludes their dist/extensions directory, or their package sets openclaw.build.bundledDist to false.
// The Dockerfile builds one of those into the image only when OPENCLAW_EXTENSIONS names it, which here
// is image.extensions. A carried patch to such a plugin therefore shipped nowhere unless someone
// remembered to list it: the image had no copy, and the package a host could install is upstream's,
// without the patch. Every iMessage patch went unshipped that way through 0.0.1-dev.193
// (azuretek/nucleo#394). So two checks compare what the patches change with what ships:
//
//   plan    before any build: every patched plugin upstream leaves out is in image.extensions, or in
//           image.patchedNotShipped with the reason it need not ship. validate-manifest runs it, so a
//           pull request that patches such a plugin goes red before it merges.
//   image   after a build: every patched plugin that is meant to ship is in the built image itself.
//           This is the one that reads the artifact, so a build that drops a listed plugin fails too.
//
// "Changed by a carried patch" is the diff from the pin to the tree, the same comparison the gate uses,
// so it needs no list kept by hand: a new patch to a plugin is seen the moment it lands.
//
//   node distro/scripts/image-extensions.mjs plan
//   node distro/scripts/image-extensions.mjs image <image-ref>
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, "..", "..");
// Where the image keeps the plugins it carries. A directory counts only with its manifest, so the
// shared node_modules directory beside them is never read as a plugin.
export const IMAGE_PLUGIN_ROOT = "/app/dist/extensions";

/** The plugin directories under extensions/ that a list of changed paths touches, sorted. */
export function extensionIdsFromPaths(paths) {
  const ids = new Set();
  for (const p of paths) {
    const parts = String(p).trim().split("/");
    // extensions/<id>/<file>: a file directly under extensions/ belongs to no plugin.
    if (parts.length >= 3 && parts[0] === "extensions" && parts[1]) {
      ids.add(parts[1]);
    }
  }
  return [...ids].toSorted();
}

/**
 * The plugins the carried patches change: every plugin directory the diff from the pin touches that
 * still exists in the tree, since a plugin a patch deletes has nothing to ship.
 */
export function patchedExtensionIds({ root = REPO_ROOT, base, head = "HEAD" }) {
  const r = spawnSync("git", ["diff", "--name-only", base, head, "--", "extensions/"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) {
    throw new Error(
      "cannot read what the carried patches change (git diff " +
        base +
        " " +
        head +
        "): " +
        String(r.stderr || "").trim(),
    );
  }
  return extensionIdsFromPaths(r.stdout.split("\n")).filter((id) =>
    existsSync(join(root, "extensions", id, "openclaw.plugin.json")),
  );
}

/**
 * The plugins upstream leaves out of its image unless OPENCLAW_EXTENSIONS names them. The exclusions
 * are read with the tree's own helper, the one the Dockerfile's plugin selection uses, so this follows
 * upstream when a re-pin changes the rule; it is loaded from the checkout being checked.
 */
export async function leftOutOfImage({ root = REPO_ROOT, ids }) {
  const helper = join(root, "scripts", "lib", "root-package-bundled-plugin-excludes.mjs");
  const { collectRootPackageExcludedExtensionDirs } = await import(pathToFileURL(helper).href);
  const excluded = collectRootPackageExcludedExtensionDirs({ cwd: root });
  return ids.filter((id) => {
    if (excluded.has(id)) {
      return true;
    }
    const pkgPath = join(root, "extensions", id, "package.json");
    if (!existsSync(pkgPath)) {
      return false;
    }
    return JSON.parse(readFileSync(pkgPath, "utf8")).openclaw?.build?.bundledDist === false;
  });
}

/**
 * Problems with the manifest's plan for the patched plugins. patched: what the patches change;
 * leftOut: those of them upstream leaves out of the image; image: the manifest's image section.
 */
export function planProblems({ patched, leftOut, image }) {
  const problems = [];
  const listed = new Set(image?.extensions ?? []);
  const notShipped = image?.patchedNotShipped ?? [];
  const exempt = new Map();
  if (!Array.isArray(notShipped)) {
    problems.push("image.patchedNotShipped must be an array of { id, reason }");
  } else {
    for (const [i, entry] of notShipped.entries()) {
      if (typeof entry?.id !== "string" || !entry.id) {
        problems.push("image.patchedNotShipped[" + i + "].id is required");
        continue;
      }
      if (typeof entry.reason !== "string" || !entry.reason.trim()) {
        problems.push("image.patchedNotShipped " + entry.id + " needs the reason it does not ship");
      }
      if (exempt.has(entry.id)) {
        problems.push("image.patchedNotShipped lists " + entry.id + " twice");
      }
      exempt.set(entry.id, entry);
    }
  }
  for (const id of leftOut) {
    if (listed.has(id) || exempt.has(id)) {
      continue;
    }
    problems.push(
      "extensions/" +
        id +
        " is changed by a carried patch, but upstream leaves it out of the image and image.extensions does not name it, so the patch would ship nowhere: add it to image.extensions, or to image.patchedNotShipped with the reason it need not ship",
    );
  }
  for (const id of exempt.keys()) {
    if (listed.has(id)) {
      problems.push(id + " is in both image.extensions and image.patchedNotShipped; keep one");
    } else if (!patched.includes(id)) {
      problems.push(
        "image.patchedNotShipped lists " +
          id +
          ", which no carried patch changes any more; remove it",
      );
    }
  }
  return problems;
}

/** The patched plugins a built image must carry: every one the manifest does not exempt. */
export function expectedInImage({ patched, image }) {
  const exempt = new Set((image?.patchedNotShipped ?? []).map((e) => e?.id));
  return patched.filter((id) => !exempt.has(id));
}

/** Problems with a built image: each expected plugin that the image does not carry. */
export function imageProblems({ expected, present, imageRef }) {
  const have = new Set(present);
  return expected
    .filter((id) => !have.has(id))
    .map(
      (id) =>
        "extensions/" +
        id +
        " is changed by a carried patch but " +
        (imageRef || "the image") +
        " has no " +
        IMAGE_PLUGIN_ROOT +
        "/" +
        id +
        "/openclaw.plugin.json, so the patch did not ship",
    );
}

/** The plugin directories a built image carries, read from the image itself. */
export function imagePluginIds(imageRef, run = spawnSync) {
  const list =
    "for d in " +
    IMAGE_PLUGIN_ROOT +
    '/*/; do [ -f "$d/openclaw.plugin.json" ] && basename "$d"; done; true';
  const r = run("docker", ["run", "--rm", "--entrypoint", "sh", imageRef, "-c", list], {
    encoding: "utf8",
    timeout: 180_000,
  });
  if (r.status !== 0) {
    throw new Error(
      "could not list the plugins in " + imageRef + ": " + String(r.stderr || r.error || "").trim(),
    );
  }
  const ids = String(r.stdout || "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  // An image with no plugins at all means the listing read the wrong place, not that every patch
  // is missing; say that instead of a list of every patched plugin.
  if (ids.length === 0) {
    throw new Error(imageRef + " lists no plugins under " + IMAGE_PLUGIN_ROOT);
  }
  return ids;
}

function readManifest(root) {
  return JSON.parse(readFileSync(join(root, "distro", "nucleo.json"), "utf8"));
}

/** The plan check over the real tree. Returns its problems. */
export async function checkPlan({ root = REPO_ROOT, manifest = readManifest(root) } = {}) {
  const patched = patchedExtensionIds({ root, base: manifest.pinnedCommit });
  const leftOut = await leftOutOfImage({ root, ids: patched });
  return planProblems({ patched, leftOut, image: manifest.image });
}

/** The image check over the real tree and a built image. Returns its problems. */
export function checkImage({ root = REPO_ROOT, manifest = readManifest(root), imageRef, run }) {
  const patched = patchedExtensionIds({ root, base: manifest.pinnedCommit });
  const expected = expectedInImage({ patched, image: manifest.image });
  return imageProblems({ expected, present: imagePluginIds(imageRef, run), imageRef });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [cmd, imageRef] = process.argv.slice(2);
  let problems;
  try {
    if (cmd === "plan") {
      problems = await checkPlan();
    } else if (cmd === "image" && imageRef) {
      problems = checkImage({ imageRef });
    } else {
      console.error("usage: image-extensions.mjs plan | image <image-ref>");
      process.exit(2);
    }
  } catch (error) {
    console.error("FAIL " + (error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
  for (const p of problems) {
    console.log("FAIL " + p);
  }
  if (problems.length) {
    process.exit(1);
  }
  console.log(
    cmd === "plan"
      ? "image plan ok: every plugin the carried patches change ships, or the manifest says why not"
      : "image ok: " + imageRef + " carries every plugin the carried patches change",
  );
}
