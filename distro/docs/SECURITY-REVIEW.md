# Monthly security review

This is the whole procedure for the monthly security review of what Núcleo carries over its pinned upstream release. It is written to be followed exactly, step by step, by a person or by an unattended agent. Every step names its command and what it produces. A step that cannot be completed stops the review and is reported as the run's result; it is never skipped.

What the review protects is in [docs/security/outside-text-threat-model.md](../../docs/security/outside-text-threat-model.md): text from outside the person must never read to the agent as its own words, as instructions or as a reason to act, and must never impersonate the assistant or the system. The review also covers authorization and visibility, secrets, shelling out, SSRF, path traversal and native URL handling.

## Inputs and outputs

| What                      | Where                                                                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The last reviewed commit  | `distro/security-review/last-reviewed.json`: `commit` (a full commit of `main`), `date` (`YYYY-MM-DD`), `report` (the report's path in this repository) |
| The carried patches       | `distro/patches/*.json` (`node distro/scripts/patches-doc.mjs` prints them as a table)                                                                  |
| This month's report       | `docs/security/reviews/YYYY-MM.md`                                                                                                                      |
| The run's one-line result | the last line the review prints, for a notification                                                                                                     |

`distro/scripts/security-review.test.mjs` checks that `last-reviewed.json` is well formed and that the report it names exists, so the gate refuses a half-recorded review.

## Steps

Work in a fresh worktree of `main` (`git worktree add --detach <dir> origin/main` from an existing checkout, after `git fetch origin main`). Never review an old checkout.

### (a) Read the last reviewed commit

```bash
node -e 'const j=require("./distro/security-review/last-reviewed.json"); console.log(j.commit, j.date, j.report)'
git merge-base --is-ancestor "$(node -p 'require("./distro/security-review/last-reviewed.json").commit')" origin/main
```

The commit must be an ancestor of `origin/main`. If it is not, stop and report "last reviewed commit is not on main".

### (b) List what changed since then

```bash
LAST=$(node -p 'require("./distro/security-review/last-reviewed.json").commit')
git log --oneline --first-parent "$LAST"..origin/main
git diff --name-status "$LAST" origin/main -- distro/patches distro/nucleo.json
git diff --stat "$LAST" origin/main -- distro .github/workflows/distro.yml Dockerfile docker-compose.yml
```

Each added or modified `distro/patches/*.json` is a patch to review; a deleted one is a retired patch and needs no review. A change to `distro/` tooling, the workflow, the Dockerfile or the compose file is reviewed as its own item. Merges of an upstream release (a re-pin) bring upstream's own changes: review only the patches the re-pin adapted, which its pull request names.

For each patch, read its pull request (the `pr` field, or the merge commit that added its file) and its diff:

```bash
git log --first-parent --format='%h %s' "$LAST"..origin/main -- distro/patches/<file>.json
git show <merge-commit> --stat
```

### (c) Triage by risk

Rank every changed item. An item is **high** when it touches any of: text the model sees (prompts, replay, tool results, seeded conversations, drafted prompts), authentication or authorization, session or automation visibility, push or notification content or delivery, network requests to a URL anyone but the operator chooses, the filesystem by a path from a request, or a shell or process spawn. It is **medium** when it touches UI that renders run output or other outside text, logging of request content, CI, release or update tooling, or a native client bridge. Everything else is **low**: a one-line reason in the report is enough ("UI layout only", "test-only", "docs").

### (d) Review each high and medium item against the checklist

Read the whole diff of the item and answer every checklist question with yes, no, or not applicable, with the file and line that settles it.

**Injection and impersonation**

1. Can text from outside the person reach the model? If so, is it inside `wrapExternalContent`'s frame, with a label that says what it is?
2. Is any row the model did not write in this conversation replayed as an assistant turn, or labelled as something the model sent?
3. Is outside text ever placed in something the person sends (a drafted prompt, a reply template) without being quoted, bounded and labelled as data?
4. Can outside text set a notification's title, category, actions or destination, or appear in a body without `sanitizeNotificationDetail` (flattened, secrets masked, invisible characters escaped, bounded)?
5. Can outside text look like an approval, a system message or the assistant in any surface (push, desktop, chat app, in-app banner)?
6. Can injected text cause an automation to be created or changed so that something new runs without an approval that shows exactly what will run?

**Authorization and visibility**

7. Does every new Gateway method check the caller's scope, and does every read filter by the caller's person, device and session visibility?
8. Can one device, page or person suppress, clear or read another's notifications, presence or withdrawals?
9. Does a fallback owner (such as the Gateway owner profile) apply only on a single-user Gateway?

**Secrets**

10. Can a token, key, credential or secret-shaped value reach a log line, a notification, a prompt, a run record or an error message?

**Shell, network and files**

11. Is every spawned process given an argument vector, never a shell string built from input? Is every command bounded by a timeout?
12. Is every outbound request to a URL a person or page supplies checked by the SSRF guard (`fetchWithSsrFGuard` or the push endpoint guard)?
13. Is every file path from a request or a stored record resolved and confined to its root, refusing `..`, absolute paths and symlinks out?
14. In CI: no `pull_request_target`, no untrusted `${{ github.event.* }}` text interpolated into a `run:` script, default token read-only, actions pinned by commit.

**Native clients**

15. Does every native bridge act only on messages from the main frame of the Gateway origin the shell opened?
16. Is every URL or path a notification or page hands the shell checked to stay inside the Gateway origin, or opened outside the app?

### (e) For each finding: an issue and a fix

1. Reproduce it with a failing test first. A finding without a test that fails is a lead, not a finding.
2. Decide its class. A vulnerability under [SECURITY.md](../../SECURITY.md) (one that crosses the trust model) is reported privately through the repository's private vulnerability reporting and never filed as a public issue or pull request. Hardening, including prompt injection on its own, is filed publicly.
3. For hardening, file a bug report issue that describes the problem plainly. Never put exploit detail for an unfixed problem in a public issue: the reproduction lives in the test.
4. Open the fix as a pull request per [CONTRIBUTING.md](../../CONTRIBUTING.md): `Closes #N`, the template's sections, its patch file in `distro/patches/` with the failing-first test listed and no patch table edited anywhere (the list is rendered from the files), and the test's output before and after the change in the Evidence section. Group findings by theme, one pull request per theme. Never edit, skip or weaken an upstream test; if one must change, stop and report the diff.
5. A finding in upstream OpenClaw that is severe is reported privately to OpenClaw, never filed publicly here.

### (f) Write the report and record the review

1. Write `docs/security/reviews/YYYY-MM.md` with: the commit range reviewed, every item with its rank (high, medium, low with its reason), every finding with its severity, status and issue and pull request, and what was left open and why.
2. Set `distro/security-review/last-reviewed.json` to the `origin/main` commit the review started from, today's date, and the report's path.
3. Land both in one pull request with its issue, as in step (e).

### (g) Print the one-line result

The review's last line is exactly:

```text
N patches reviewed, M findings, K fixed
```

where N counts the high and medium items reviewed in step (d), M the findings from step (e), and K the findings whose fix has merged. Nothing follows that line.
