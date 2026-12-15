// What a dev release says about our patches: only what changed since the previous release.
//
// The notes used to list every carried patch on every build, so a reader could not tell which patches a
// build actually brought. Now a release names the patches added, updated or removed since the release
// before it, and links the full manifest at its own commit for anyone who wants the whole list. A patch
// is identified by its branch, because its number is renumbered as patches land and leave. A patch is
// updated when its manifest entry changed: its subject, what it fixes, its tests, its upstream PR or its
// test runner.

const COMPARED = ["subject", "featureOrFix", "tests", "pr", "runner"];

function entryKey(patch) {
  return patch.branch || patch.subject;
}

function sameEntry(a, b) {
  return COMPARED.every(
    (field) => JSON.stringify(a[field] ?? null) === JSON.stringify(b[field] ?? null),
  );
}

/** Splits the current patch list into what was added, updated and removed since `previous`. */
export function patchChanges(previous, current) {
  const before = new Map((previous || []).map((p) => [entryKey(p), p]));
  const now = new Map((current || []).map((p) => [entryKey(p), p]));
  const added = [];
  const updated = [];
  for (const [key, patch] of now) {
    const old = before.get(key);
    if (!old) added.push(patch);
    else if (!sameEntry(old, patch)) updated.push(patch);
  }
  const removed = [...before].filter(([key]) => !now.has(key)).map(([, patch]) => patch);
  return { added, updated, removed };
}

/** The tag of the newest release other than `excludeTag`, dev or full, or null when there is none. */
export function previousReleaseTag(releases, excludeTag) {
  const candidates = (releases || [])
    .filter((r) => r.tagName && r.tagName !== excludeTag && !r.isDraft)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return candidates.length ? candidates[0].tagName : null;
}

// A patch's `pr` is upstream's pull request unless its entry says `"prRepo": "fork"`: the number alone
// cannot tell them apart, and linking fork PR #200 to upstream #200 named an unrelated change.
function patchLine(p, repo) {
  if (!p.pr) return "- " + p.subject;
  const [label, base] =
    p.prRepo === "fork"
      ? ["#" + p.pr, "https://github.com/" + repo + "/pull/"]
      : ["openclaw#" + p.pr, "https://github.com/openclaw/openclaw/pull/"];
  return "- " + p.subject + " ([" + label + "](" + base + p.pr + "))";
}

// A patch leaves the series when upstream fixed it, replaced it, or removed what it changed. The
// manifest's `retired` list keeps that decision beside the branch, so the release that drops the patch
// says why, and a removal with no recorded decision says so rather than passing silently.
function removedLine(p, repo, retired) {
  const entry = (retired || []).find((r) => r.branch === p.branch);
  return (
    patchLine(p, repo) +
    (entry ? ". Why: " + entry.reason + "." : ". No reason was recorded for removing it.")
  );
}

/**
 * The patch section of a dev release's notes. `previous` is `{ tag, pinnedTag, patches }` read from the
 * previous release's manifest, or null when there is no earlier release to compare against.
 * `unreadableTag` names an earlier release whose manifest could not be read, so every patch is listed
 * with that reason rather than presented as a first release.
 */
export function patchSection({ repo, head, pinnedTag, patches, previous, unreadableTag, retired }) {
  const manifestLink =
    "[distro/nucleo.json](https://github.com/" + repo + "/blob/" + head + "/distro/nucleo.json)";
  const lines = [];
  if (!previous) {
    const why = unreadableTag
      ? "The manifest of " + unreadableTag + " could not be read, so every patch is listed:"
      : "First release to compare against, so every patch is new:";
    lines.push("## Patches", "", why, "");
    lines.push(...patches.map((p) => patchLine(p, repo)));
    return lines;
  }
  const { added, updated, removed } = patchChanges(previous.patches, patches);
  lines.push("## Changes since " + previous.tag, "");
  if (previous.pinnedTag && previous.pinnedTag !== pinnedTag) {
    lines.push(
      "Upstream pin moved from OpenClaw " + previous.pinnedTag + " to " + pinnedTag + ".",
      "",
    );
  }
  const groups = [
    ["Added", added],
    ["Updated", updated],
    ["Removed", removed],
  ];
  let any = false;
  for (const [title, list] of groups) {
    if (!list.length) continue;
    any = true;
    const line =
      title === "Removed" ? (p) => removedLine(p, repo, retired) : (p) => patchLine(p, repo);
    lines.push("### " + title, "", ...list.map(line), "");
  }
  if (!any) lines.push("No patch changes since " + previous.tag + ".", "");
  lines.push(
    "This build carries " +
      patches.length +
      " patches in all; the full list is in " +
      manifestLink +
      ".",
  );
  return lines;
}
