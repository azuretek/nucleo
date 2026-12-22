// Reads the manifest: nucleo.json for every shared value, plus one file per carried patch.
//
// ★ Why one file per patch: patches used to sit in one array in nucleo.json, numbered by hand. Two
// branches that each added a patch both edited the end of that array and both took the next number,
// so every pair of patch PRs conflicted and one of them was renumbered. A patch is now one file named
// after its branch, so adding one never touches another, and the branch is its only identity.
//
// Layout, beside nucleo.json:
//   patches/<branch>.json   one carried patch; "/" in the branch is "__" in the file name
//
// Order is by `carriedSince` (the date the patch was first carried, YYYY-MM-DD), then by name, so the
// order is a property of the files and never of how a directory happens to list them. The name lives in
// the `branch` field and is a name, not a ref: every patch is carried on main.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const PATCH_DIR = "patches";

// The branch a re-pin merges an upstream release on, and the pull request it lands from. One owner,
// because the re-pin command, the pipeline and the driver all name it.
export function repinBranchName(tag) {
  return "nucleo/repin-" + tag;
}

/** The file a patch lives in, named for its `branch` field. Reversible because a name may not contain "__". */
export function patchFileName(branch) {
  return branch.replaceAll("/", "__") + ".json";
}

/** The branch a patch file belongs to, or null for a name no branch maps to. */
export function branchFromFileName(name) {
  if (!name.endsWith(".json")) {
    return null;
  }
  return name.slice(0, -".json".length).replaceAll("__", "/");
}

/** Carried order: oldest carried first, then by name. Docs and release notes list patches this way. */
export function comparePatches(a, b) {
  const byDate = String(a.carriedSince).localeCompare(String(b.carriedSince));
  if (byDate !== 0) {
    return byDate;
  }
  return a.branch < b.branch ? -1 : a.branch > b.branch ? 1 : 0;
}

/** A copy of `patches` in carried order. */
export function orderPatches(patches) {
  return patches.toSorted(comparePatches);
}

/** Every patch file in `dir`, parsed, with the file name it came from, in carried order. */
export function readPatchFiles(dir) {
  if (!existsSync(dir)) {
    return [];
  }
  const patches = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) {
      continue;
    }
    const patch = JSON.parse(readFileSync(join(dir, name), "utf8"));
    Object.defineProperty(patch, "file", { value: name, enumerable: false });
    patches.push(patch);
  }
  return orderPatches(patches);
}

/**
 * The manifest at `manifestPath` with `patches` filled from the patch directory beside it. An inline
 * `patches` array is the old layout and is refused, so there is never a second copy to drift.
 */
export function loadManifest(manifestPath) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.patches !== undefined) {
    throw new Error(
      manifestPath +
        " still lists patches inline; each patch is one file under " +
        PATCH_DIR +
        "/ beside it",
    );
  }
  manifest.patches = readPatchFiles(join(dirname(manifestPath), PATCH_DIR));
  return manifest;
}

/**
 * The patches a past commit carried, read through `show(path)` (returns the file text or null) and
 * `list(dir)` (returns the file names in a directory, or null). Before the split, patches were an
 * array inside nucleo.json, and a release made then is still read that way.
 */
export function patchesAtCommit({ manifestText, list, show, distroDir = "distro" }) {
  const manifest = JSON.parse(manifestText);
  if (Array.isArray(manifest.patches)) {
    return { manifest, patches: manifest.patches };
  }
  const names = list(distroDir + "/" + PATCH_DIR) || [];
  const patches = [];
  for (const name of names) {
    if (!name.endsWith(".json")) {
      continue;
    }
    const text = show(distroDir + "/" + PATCH_DIR + "/" + name);
    if (text === null) {
      throw new Error("unreadable patch file " + name);
    }
    patches.push(JSON.parse(text));
  }
  return { manifest, patches: orderPatches(patches) };
}
