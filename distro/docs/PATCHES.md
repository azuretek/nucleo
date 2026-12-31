# Patches we carry

Each carried patch is one file in `distro/patches/`, named after its branch, and that file is the machine-readable copy. A patch is identified by its branch alone; nothing numbers it. "Upstream" is a pull request on openclaw/openclaw, "fork" one on this repository, and "ours" is work with no pull request yet, named with its fork issue when it has one. A fix leaves the series once the release we pin includes it; performance work upstream does not want stays on purpose.

This page describes the patch files and lists none of them. The list is rendered from the patch files and from `retired` in `nucleo.json` wherever it is read, so a patch pull request adds its own file and edits nothing shared, and two patch pull requests never conflict:

- **[What we change](https://nucleo.azuretek.com/changes)** on the site, rebuilt from `main` after every merge, lists every carried change with its upstream status and every retired one with why.
- **`node scripts/patches-doc.mjs`** (run from `distro/`) prints the full tables for any checkout, with each patch's branch, in replay order: the date each was first carried, then the branch name.

Never commit a generated table here: `validate-manifest.mjs` fails when this page lists a patch.

## A patch file

`distro/patches/<branch>.json`, where each `/` in the `branch` field is `__` in the file name (`nucleo/product-name` is `nucleo__product-name.json`). A name may not contain `__`, so the file always maps back to exactly one patch.

| Key            | Required             | Meaning                                                                                       |
| -------------- | -------------------- | --------------------------------------------------------------------------------------------- |
| `branch`       | yes                  | the patch's name and identity; a name, not a ref, since every patch is carried on `main`      |
| `carriedSince` | yes                  | the date the patch was first carried, `YYYY-MM-DD`; it orders the tables, ties broken by name |
| `pr`           | yes                  | the pull request number, or `null` while there is none                                        |
| `prRepo`       | whenever `pr` is set | `"upstream"` (openclaw/openclaw) or `"fork"` (this repository)                                |
| `issue`        | no                   | the issue on this repository that states the problem, for a patch with no pull request yet    |
| `runner`       | no                   | `"repo"` runs its tests through the repository's own runner instead of bare Vitest            |
| `subject`      | yes                  | one line saying what the patch does                                                           |
| `featureOrFix` | yes                  | the behaviour the patch exists for, which its tests prove                                     |
| `tests`        | yes                  | the test files that prove it; empty only when a build step's `covers` names the patch         |
| `upstream`     | no                   | its upstream triage: `disposition`, `reason`, `order`, `after` (see below)                    |

A retired patch is an entry in `retired` in `nucleo.json` (its name, subject, the pin it left on, and why), not a file: it is a decision about a patch, kept beside the manifest so the release that drops it can say why. A patch carried again is removed from `retired`.

## How a patch is carried

1. Write it on a topic branch cut from `main`, which is the pinned release plus everything we carry, and land it as a pull request to `main`. That is the only place a patch lives.
2. Add its file under `distro/patches/` in the same pull request, with the feature or fix it exists for and the tests that prove it, so its status is a lookup rather than a memory. Run `node scripts/validate-manifest.mjs` from `distro/`. Edit no other file to list the patch: the site and `node scripts/patches-doc.mjs` render the list from the files.
3. If it fixes upstream, fix it here first, then open it upstream as an issue and a pull request from a topic branch against their `main`, and record that pull request in the patch file (`pr`, `prRepo: "upstream"`). A change the upstream pull request picks up later, from a review, a lint or a check, lands here first too.
4. The gate accepts a patch on its feature or fix, by its tests, never on its diff being present.
5. A later change to a carried patch is another pull request to `main`. There is no patch branch to keep in step.

## Where a patch goes upstream

`upstream.disposition` is `"file"` for a patch that should go upstream or `"distro-only"` for one that stays here, and `reason` says why. A `"file"` patch is filed in `order`, and only once every patch named in `after` has merged upstream, because an upstream pull request is never stacked on another unmerged one. A patch that already has an upstream pull request needs no triage: the pull request is its status. The carry drive reads these fields from `main` and files at most three at a time.

## Carried and left to upstream

A re-pin merges the new upstream release into `main`. Where it conflicts with a patch, the maintainer resolves it upstream-first: when upstream already solves the problem, take upstream's code and retire the patch in the same pull request; otherwise keep our fix. The gate's patch tests then show which patches still hold on the new release.
