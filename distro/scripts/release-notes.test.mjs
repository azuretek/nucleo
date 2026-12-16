import assert from "node:assert/strict";
import { test } from "node:test";
import { patchChanges, patchSection, previousReleaseTag } from "./release-notes.mjs";

const a = { n: 1, branch: "fix/a", subject: "fix a", featureOrFix: "a", tests: ["a.test.ts"] };
const b = {
  n: 2,
  branch: "fix/b",
  subject: "fix b",
  featureOrFix: "b",
  tests: ["b.test.ts"],
  pr: 10,
};
const c = { n: 3, branch: "fix/c", subject: "fix c", featureOrFix: "c", tests: ["c.test.ts"] };

test("a patch present only now is added, one present only before is removed", () => {
  const { added, updated, removed } = patchChanges([a, b], [a, c]);
  assert.deepEqual(
    added.map((p) => p.branch),
    ["fix/c"],
  );
  assert.deepEqual(updated, []);
  assert.deepEqual(
    removed.map((p) => p.branch),
    ["fix/b"],
  );
});

test("a changed manifest entry is updated, and a renumbered one is not", () => {
  const renumbered = { ...a, n: 7 };
  const retested = { ...b, tests: ["b.test.ts", "b2.test.ts"] };
  const { added, updated, removed } = patchChanges([a, b], [renumbered, retested]);
  assert.deepEqual(added, []);
  assert.deepEqual(
    updated.map((p) => p.branch),
    ["fix/b"],
  );
  assert.deepEqual(removed, []);
});

test("a patch moved into its own file is not updated by the move", () => {
  // Before the split an entry carried a number and left prRepo out for an upstream PR; its file
  // has no number, says "upstream", and records the date it was first carried.
  const before = { ...b, n: 2 };
  const { n, ...rest } = before;
  const after = { ...rest, prRepo: "upstream", carriedSince: "2026-10-18" };
  assert.equal(n, 2);
  assert.deepEqual(patchChanges([before], [after]), { added: [], updated: [], removed: [] });
  const moved = { ...after, prRepo: "fork" };
  assert.deepEqual(
    patchChanges([before], [moved]).updated.map((p) => p.branch),
    ["fix/b"],
  );
});

test("the previous release is the newest other tag, dev or full, never a draft", () => {
  const releases = [
    { tagName: "v0.0.1-dev.135.3a97e0e503", createdAt: "2026-12-10T00:00:00Z" },
    { tagName: "v0.0.1-dev.136.aaaaaaaaaa", createdAt: "2026-12-16T00:00:00Z" },
    { tagName: "v0.0.1-dev.137.bbbbbbbbbb", createdAt: "2026-12-17T00:00:00Z", isDraft: true },
    { tagName: "v0.0.1", createdAt: "2026-12-12T00:00:00Z" },
  ];
  assert.equal(previousReleaseTag(releases, "v0.0.1-dev.136.aaaaaaaaaa"), "v0.0.1");
  assert.equal(previousReleaseTag([], "x"), null);
});

test("the notes list only what changed and link the full patch list", () => {
  const lines = patchSection({
    repo: "owner/fork",
    head: "abc123",
    pinnedTag: "v2026.9.8",
    patches: [a, { ...b, subject: "fix b better" }, c],
    previous: { tag: "v0.0.1-dev.135.3a97e0e503", pinnedTag: "v2026.9.8", patches: [a, b] },
  });
  const text = lines.join("\n");
  assert.match(text, /## Changes since v0\.0\.1-dev\.135\.3a97e0e503/);
  assert.match(text, /### Added\n\n- fix c/);
  assert.match(text, /### Updated\n\n- fix b better \(\[openclaw#10\]/);
  assert.doesNotMatch(text, /- fix a/);
  assert.doesNotMatch(text, /### Removed/);
  assert.match(text, /carries 3 patches in all/);
  assert.match(text, /tree\/abc123\/distro\/patches\)/);
});

test("no change says so, and a moved pin is named", () => {
  const same = patchSection({
    repo: "o/f",
    head: "h",
    pinnedTag: "v2026.9.8",
    patches: [a],
    previous: { tag: "t", pinnedTag: "v2026.9.8", patches: [a] },
  }).join("\n");
  assert.match(same, /No patch changes since t\./);
  const moved = patchSection({
    repo: "o/f",
    head: "h",
    pinnedTag: "v2026.12.12",
    patches: [a],
    previous: { tag: "t", pinnedTag: "v2026.9.8", patches: [a] },
  }).join("\n");
  assert.match(moved, /pin moved from OpenClaw v2026\.9\.8 to v2026\.12\.12/);
});

test("with no earlier release every patch is listed", () => {
  const text = patchSection({
    repo: "o/f",
    head: "h",
    pinnedTag: "p",
    patches: [a, b],
    previous: null,
  }).join("\n");
  assert.match(text, /- fix a\n- fix b/);
  assert.match(text, /First release/);
});

test("a fork PR links to the fork, an upstream PR to upstream", () => {
  const forkPatch = { branch: "nucleo/x", subject: "fork fix", pr: 200, prRepo: "fork" };
  const text = patchSection({
    repo: "owner/fork",
    head: "h",
    pinnedTag: "p",
    patches: [forkPatch, b],
    previous: null,
  }).join("\n");
  assert.match(text, /- fork fix \(\[#200\]\(https:\/\/github\.com\/owner\/fork\/pull\/200\)\)/);
  assert.match(
    text,
    /- fix b \(\[openclaw#10\]\(https:\/\/github\.com\/openclaw\/openclaw\/pull\/10\)\)/,
  );
});

test("an unreadable previous manifest lists every patch and says why", () => {
  const text = patchSection({
    repo: "o/f",
    head: "h",
    pinnedTag: "p",
    patches: [a],
    previous: null,
    unreadableTag: "v0.0.1-dev.1.aaaaaaaaaa",
  }).join("\n");
  assert.match(text, /manifest of v0\.0\.1-dev\.1\.aaaaaaaaaa could not be read/);
  assert.doesNotMatch(text, /First release/);
});

test("a removed patch carries the decision recorded for it, and says when none was", () => {
  const lines = patchSection({
    repo: "owner/fork",
    head: "abc123",
    pinnedTag: "v2",
    patches: [a],
    previous: { tag: "v0.0.1-dev.1", pinnedTag: "v1", patches: [a, b, c] },
    retired: [
      {
        branch: "fix/b",
        subject: "fix b",
        retiredOn: "v2",
        reason: "upstream merged it as openclaw#10",
      },
    ],
  });
  const text = lines.join("\n");
  assert.match(text, /### Removed/);
  assert.match(
    text,
    /- fix b \(\[openclaw#10\]\(https:\/\/github\.com\/openclaw\/openclaw\/pull\/10\)\)\. Why: upstream merged it as openclaw#10\./,
  );
  assert.match(text, /- fix c\. No reason was recorded for removing it\./);
});
