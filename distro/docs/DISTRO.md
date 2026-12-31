# Núcleo distro: how to run it

**Núcleo** (accent in branding, `nucleo` in every identifier) is our OpenClaw distribution: OpenClaw pinned to an official upstream release tag, carrying our patches, built from our own source, and gated before any tag moves. The source and code name inside stay OpenClaw so upstream merges keep working; what people see from outside the code is Núcleo.

**Everything shared lives in `nucleo.json`.** The upstream repo, the pinned tag, the distro branch, the retired patches, the image and tag scheme, the gate steps and the log directory. Change a value there, never in a script. **Each carried patch is one file in `patches/`**, named after its `branch` field (`/` becomes `__`), so adding a patch never edits another one and two patch PRs never conflict over a shared list or a number. That field is the patch's name, not a ref: **every patch lives on `main`**, which is the one source of truth, and no per-patch branch is read. Patches are listed in the order of each file's `carriedSince` date, ties broken by name. `scripts/manifest.mjs` is the one reader every script uses; [PATCHES.md](PATCHES.md) documents the file. No committed file lists the patches: the site and `scripts/patches-doc.mjs` render the list from the files when it is read. **Everything about one host lives in `nucleo.local.json`** beside it (see [Setting up a host](#setting-up-a-host)).

**This file is the whole procedure.** Nothing outside this repository is needed to re-pin, gate, build or watch the distro.

**★ `main` moves only by a merged pull request, and every change reaches it that way, a re-pin included.** The fork has several maintainers, and a pull request to `main` is the one workflow every one of them already uses. The commit replay this replaced asked each maintainer to keep a second, pin-based branch per patch in step by hand, and measured on 2026-12-21 it could no longer assemble the fork: 29 of 34 patches did not land, because 9 branches had been deleted, renamed or never pushed and the other 20 dragged upstream's 9.x release commits in behind them (#255).

## Commands

All paths are relative to `distro/`.

```bash
node scripts/pin-and-build.mjs                          # report: is main covered, is a newer release out
node scripts/pin-and-build.mjs --repin <tag>            # dry run of a re-pin onto <tag>
node scripts/pin-and-build.mjs --repin <tag> --apply    # merge <tag> on a re-pin branch, verify, push, open its PR
node scripts/pin-and-build.mjs --idle                   # exit 0 only when no run is in progress

node scripts/nucleo.mjs repin   [--tag <tag>] [--dry-run]  # merge an upstream release into main on nucleo/repin-<tag>
node scripts/nucleo.mjs verify               # HEAD holds the pin, carries changes, no merge half done, every patch test present
node scripts/nucleo.mjs gate                 # run the manifest's gates on the RESULT, write a dated log
node scripts/nucleo.mjs build   [--dry-run]  # build the gateway image from the pinned tree
node scripts/nucleo.mjs publish [--dry-run]  # push the tag, only with a green gate log for that commit
node scripts/nucleo.mjs status               # where the pin, the branch and the last gate log stand

node scripts/validate-manifest.mjs           # the manifest and every patch file are valid, and no patch table is committed
node scripts/patches-doc.mjs                 # print the carried and retired patch tables from the files
node scripts/patch-tests.mjs <checkout> [branch] [--list]  # run, or with --list only resolve, the patch tests
```

## Re-pinning onto a new upstream release

A re-pin is a pull request that merges the new upstream release tag into `main`. `pin-and-build.mjs --repin <tag> --apply` runs it; the stages belong to `pipeline.mjs`, which writes one run record per run naming the pin and the `main` it merged onto, so read the record before believing a summary.

1. **Assemble and verify**, on the authoritative checkout: `pipeline.mjs run --only assemble,verify --tag <tag>`. `assemble` (`nucleo.mjs repin`) cuts `nucleo/repin-<tag>` from `main`, merges the tag into it and, on a clean merge, moves `pinnedTag` and `pinnedCommit` in `nucleo.json`. `verify` checks that branch: it holds the pin, carries changes beyond it, has no merge half done, holds every test a patch names, and duplicates no declaration.
2. **Handoff**: `pipeline.mjs run --only handoff --tag <tag>` pushes `nucleo/repin-<tag>` as a new branch, inside the workflow guard described below, and the driver opens its pull request into `main`. Nothing is force-pushed and nothing on `main` is replaced, so the way back is closing that pull request.
3. **GitHub**: the pull request runs `distro.yml`'s `lint` and `tests`, and each carried patch's own tests decide whether it still works on the new release. Merging it starts the push run that builds the image and publishes the dev pre-release (see [Continuous integration](#continuous-integration)).

**A merge that conflicts stops at assemble** and is left in progress on the re-pin branch, with the conflicting files named in the run's log. A maintainer resolves each one **upstream-first**: where upstream already solves what one of our patches fixes, take upstream's code and retire that patch's file in the same pull request; otherwise keep our fix and integrate it. Then commit, set the pin in `nucleo.json`, run `nucleo.mjs verify`, push the branch and open the pull request by hand.

**Without `--repin` the driver only reports.** It says whether `main` is covered by a successful `distro.yml` push run for exactly its commit, alerts when that run failed (a red `main` is fixed by a pull request, never by reassembling), and names a newer upstream release when there is one.

**One run at a time.** A lock refuses a second run, because two long git operations in one worktree corrupt the index. A lock whose holder is dead is cleared at once.

## Watching a run

Follow the gate and the build on GitHub, in the run the driver names (`gh run watch <id> --repo azuretek/nucleo`). The driver appends one timestamped line per stage start and end and per result to `events.log` in its log directory, so a finished run can be read afterwards.

**A red gate names its cause in the job log.** When a step fails, the gate prints the reason lines from that step's log (type errors, the failing row of upstream's check summary, failing tests), annotates the run with each one, adds them to the run summary, and folds the end of the step log into the job log. Warnings a step printed into its log are re-emitted as warnings, never as the cause. `scripts/gate-report.mjs` owns which lines count. The full step logs are still kept as the `gate-logs` artifact for 14 days.

## The gate tests our patches, not upstream

The gate runs our own `lint` step, scoped to changed paths, then `tests`. The `lint` step also type-checks the tests a change can affect, with the graphs of upstream's own test type-check, `check:test-types`, because nothing else type-checks a test: Vitest strips types without checking them, the image build compiles production code only, and a carried patch or a re-pin can change a type a test relies on while the test still passes at run time. It does not run upstream's aggregate `check`: that pipeline covers the whole tree, including upstream's production typecheck and boundary builds, and upstream has already run it before the release we pin. The tree is compiled once, by the image build that follows a green gate: upstream's build ran in the gate and again inside the Dockerfile, so the gate's copy compiled the same code a second time (about 17 minutes) and is gone. A compile error now stops the chain at the image build, still before anything is published. `tests` runs each carried patch's own tests, the ones its upstream PR adds or changes, listed as `tests` in `nucleo.json`. Upstream's full suite does not run here: upstream already runs it before every release, so running it again re-tests code we did not change.

- **Tooling coverage runs the tooling.** The duplicate-source exclusion runs the scan CLI against tracked fixture files; the boundary timeout runs the preparation CLI with a controlled declaration worker; the timer stub and Vitest cache hook are checked by the pinned strict compiler, including test/config source that the image build excludes. These are manifest tests, not image-build coverage. Distro `*.test.mjs` files run with Node's test runner; upstream test files run with bare Vitest (`pnpm exec vitest run`) by default. A patch whose tests need the repository's own runner, the command `pnpm test` runs (`scripts/test-projects.mts`), sets `"runner": "repo"` in its patch file: its test files then get the Vitest config and prepared workers they run with upstream, a listed non-test input such as a tsconfig must exist but is not passed to the runner, and when any such patch lists an E2E test the gate prepares the E2E runtime once and those patches reuse it. Bare Vitest stays the default because some carried tests have only ever passed there; moving a patch to the repository runner is a deliberate change made with its tests green.
- **Every carried patch names its tests.** A patch whose tests are absent from the tree fails `tests`, so a patch cannot ride along untested.
- **A build-only patch with no test file of its own** is listed in the responsible `buildSteps[].covers` entry. The image build exercises Dockerfile changes, follows a green gate, and stops the chain when it fails. Compilation does not substitute for duplicate scanning, boundary preparation, or test-tree typechecking, which the `lint` step runs.
- **A patch may tighten a baseline upstream owns**, such as `config/assertion-safety-baseline.txt`, by deleting a line its fix made stale. A re-pin merge keeps that deletion unless upstream changed the same lines, which is a conflict the maintainer resolves; never resolve one by adding an allowance back, because that loosens the ratchet.
- **Changes that only speed up upstream's tests are not carried.** Making their suite faster is not part of testing our changes.

## Upstream workflows stay in the tree and never run here

Upstream reads its own workflow files as source: a test-worker asset list names one, and about 164 tests parse them, so deleting them kills the test leg before a single test runs. They stay. The handoff switches Actions off, pushes, disables by id every workflow that is not `.github/workflows/distro.yml`, switches Actions back on and disables again. GitHub registers pushed workflows while Actions is off, so none can start; the first run disabled 110 with 0 runs. `distro.yml` fails if any other workflow is active, and a workflow that first appears in a new pin is caught the same way. The driver needs a GitHub token allowed to change the repository's Actions settings.

## What the image carries

The image builds in the plugins listed in `image.extensions`, passed to the Dockerfile as `OPENCLAW_EXTENSIONS`. Upstream publishes those plugins separately and leaves them out of the image otherwise: the root `package.json` excludes their `dist/extensions` directory, or their own package sets `openclaw.build.bundledDist` to `false`. Each listed plugin is there because a carried patch changes it, so the image runs the code the gate tested: `imessage` for the iMessage patches (the Cuate transport, observe-only mode and the rest), `lobster` for the lobster adapter fix. Upstream's npm package for such a plugin is never a substitute, because it lacks our patches.

**Every plugin a carried patch changes ships in the image, or the manifest says why it does not.** `distro/scripts/image-extensions.mjs` reads the plugins the carried patches change from the diff between the pin and the tree, so no list is kept by hand. Its plan check runs in `validate-manifest.mjs` on every pull request and fails when a patched plugin that upstream leaves out is in neither `image.extensions` nor `image.patchedNotShipped`, where each entry carries the reason it need not ship. Its image check reads the built image and fails when a patched plugin that is not exempted lacks `/app/dist/extensions/<id>/openclaw.plugin.json`: the release job runs it on the pushed image before the dev release is published, and a local `nucleo.mjs build` runs it on the image it just built. Through 0.0.1-dev.193 the image carried none of the iMessage patches, because nothing compared the two (azuretek/nucleo#394). `diagnostics-otel` and `diagnostics-prometheus` are exempted: `nucleo/native-attention-push` keeps both exporters in step with the event it adds, and building them in would load them at every gateway start, which is a decision of its own.

**The image carries two versions, and only one is OpenClaw's.** `OPENCLAW_DOCKER_BUILD_VERSION` is the pin's own version, so `package.json`, `build-info.json` and every plugin compatibility check see exactly what upstream shipped. Núcleo's number travels beside it as `NUCLEO_VERSION` and the separate `nucleoVersion` field in `dist/build-info.json`. The build stamps that field before packaging; a nonblank runtime `NUCLEO_VERSION` overrides it, and an absent or blank override falls back to the image stamp. Neither changes the upstream compatibility version. The product version is what `nucleo --version` shows and what the release check compares. A build of ours is therefore never mistaken for an upstream version, and the compatibility shim that stood in for it is gone.

The image's update notices name this fork's releases, never the upstream npm package. The build passes `OPENCLAW_UPDATE_GITHUB_REPO` (the fork's `owner/repo`) to the Dockerfile, which keeps it as an environment variable, and `nucleo/update-source` makes the update check read that repository's GitHub releases when it is set. A dev image reports its full version, `<version>-dev.<build>`, so one dev build can see that the next is newer, and a release is never handed to the package auto-updater, because an image is replaced, not updated in place.

## Setting up a host

Copy `nucleo.local.example.json` to `nucleo.local.json` beside the manifest (it is gitignored) and set this host's values: the checkout, the log directory, and optionally an alert script that takes `--subject` and `--body`. The committed manifest carries placeholders on purpose, and every script refuses an unresolved one rather than guessing. The assembly host needs a full, non-shallow clone of the fork, and `gh` signed in with a token allowed to change the repository's Actions settings, for the workflow guard.

## A newer upstream release is reported, never applied on its own

The driver names a newer upstream release and leaves it alone until a maintainer asks for the re-pin with `--repin <tag>`. A pin change lands together with any conflict resolution and patch retirement, which is a judgement rather than a step; [UPGRADE.md](UPGRADE.md) covers it.

## The traps this exists to avoid, all measured

- **★ A shallow clone cannot re-pin.** A merge needs the history back to the merge base, so `repin` and
  `verify` refuse a shallow checkout.
- **A work or test host clones blobless, not shallow:** `git clone --filter=blob:none git@github.com:azuretek/nucleo.git`, then fetch the pinned tag from upstream (`git fetch https://github.com/openclaw/openclaw.git tag <pinnedTag>`), since the fork carries no upstream tags. It keeps every commit, so ancestry checks and merges still work, and fetches file contents only when they are needed. Cloning the assembly checkout instead copies every branch and object it ever fetched.
- **★ A per-patch branch is a second copy nobody keeps.** The commit replay needed one pin-based branch per
  patch; by 2026-12-21, 9 of 34 were deleted, renamed or never pushed, and the rest, cut from a re-pin merge,
  carried upstream's older release commits that came out empty on the new pin. Every patch lives on `main` now.
- **★ The policy is upstream-first**: where upstream already solved the issue, take upstream and drop our change
  for that file; otherwise keep our fix and integrate it. The maintainer applies it while resolving a re-pin's
  conflicts, and the gate's patch tests decide whether the integration was sound.
- **★ Never run two long git operations in one worktree.** A second `reset --hard` races the first, corrupts the
  index, and makes `git apply -3` report success while changing nothing. Verify `HEAD` and `git status` between
  runs.
- **★ A green gate log is per COMMIT.** A tag bump is refused without a log naming that exact commit, because a
  re-run of the gates is not evidence about the artifact.
- **Ancestry alone is not verification.** A commit can be an ancestor while its change is absent from the tree,
  which is why the acceptance check is each patch's own tests, run by the gate, and `verify` only checks that
  they exist.

## Base every change on main

**★ Cut a change from `main` and land it as a pull request to `main`.** `main` is the pinned release plus
everything we carry, so a branch cut from it is authored against exactly the code that ships, and the strategy
holds: we improve a stable release and never fall far behind upstream, because a re-pin merges the next
release in. Upstream's own `main` is unreleased code, so a fix we also send upstream is written for our `main`
first and carried to an upstream topic branch from there.

## The build is automatic; the roll is not

The chain builds an image on its own. Publishing a tag and rolling it out stay deliberate, because they replace a running service, and `pin-and-build.mjs` never publishes. Logs land under the manifest's `logs` directory.

## The app release train

**A release that changes a file the Núcleo app depends on tells the app.** The app (`azuretek/nucleo-client`) reads things from the gateway that no type system checks: the Control UI shell's marker attributes, the hello fields its About names, the product and client identity globals, the pairing close and its reason strings, the `chat.send` frame its reconnect shim rewrites, and the classes and values its chrome borrows. `nucleo.json`'s `clientContract` is the one list of the files that produce them, each with the app's `core/spec` files it backs and why. After `release-dev` publishes a dev release, the release job runs `scripts/client-contract.mjs dispatch`, which compares this release with the one before it and, when a listed file changed, sends the app a `nucleo-release` repository_dispatch naming the release, its commit and the files. The app's `.github/workflows/gateway-release.yml` opens the pull request that moves its pin, `core/spec/gateway-release.json`, so the app's whole gate runs against the release, and merging it ships an app dev build. A release with no earlier release to compare with tells the app too: a bump nobody needed costs one app build, while a contract change nobody heard about costs a broken app.

**The token is the release-train GitHub App's**, installed on the app's repository alone with contents and pull-requests write. Its client id and private key are the `RELEASE_TRAIN_APP_CLIENT_ID` and `RELEASE_TRAIN_APP_KEY` Actions secrets, in this repository and in the app's: the app opens its pull request with the same App, because one opened with `GITHUB_TOKEN` starts no workflow until a maintainer approves it. Without the secrets the step says the train is not connected, as a warning and in the run summary, and the release stands.

**A listed file that moves fails the tooling tests, on purpose.** `scripts/client-contract.test.mjs` fails when a path in the list is not in the tree, so a re-pin that moves or renames one is caught in its own pull request rather than silently matching nothing; point the entry at the file's new home. Add an entry when the app starts depending on something new: the app's spec names the gateway file it was measured against.

**Check the chain without moving the pin.** `node distro/scripts/client-contract.mjs decide --tag <tag> --base <commit>` and `dispatch --dry-run` say what a release would send without sending it. `dispatch --tag <a published tag> --rehearsal`, with an installation token of the App in `NUCLEO_CLIENT_TRAIN_TOKEN`, sends a rehearsal: the app opens its pull request as a draft and closes it at once.

## Host roles

**The assembly host holds the one authoritative checkout.** A re-pin merges there, on durable storage, because that is where history and anything that grows belongs. Tests and builds run on GitHub's hosted runners, which keep nothing between runs except the caches GitHub stores.

The consequence for the code: the shallow-clone refusal guards the operations that need history (repin and verify), and not gate or build, which need one commit tree rather than its ancestry.

## Continuous integration

Test and build run on GitHub's hosted runners, like the Núcleo app and Cuate. `distro.yml` runs `lint` and `tests` on every pull request, the two checks the branch ruleset requires.

**Each tests part keeps three compile caches between runs.** Node's compile cache, kept under the runner's home directory because `actions/cache` refuses a path with a `..` segment and saves nothing; the transform cache of tsx, which compiles every TypeScript file a test loads outside Vite, that is the gateway's worker threads and the plugins its loader brings in; and Vitest's own module cache in the checkout's `.cache/vitest`, which holds every module a test imports through Vite, the gateway's own source included. A hosted runner starts without any of them, so without the caches every run compiled that source again, inside the timeout of a test that starts a whole gateway such as the catalog startup case. The Vitest cache is keyed by upstream's fingerprint of the transform inputs (`.github/actions/setup-node-env/transform-fingerprint.mjs`), so an archive built from other inputs is never restored, and `scripts/test-caches.test.mjs` checks that the tests job restores all three.

**The lint and tests steps run as parallel parts.** One job runs per entry of the manifest's `lintParts` and `testParts`, with `NUCLEO_LINT_PART` or `NUCLEO_TEST_PART` naming its share, and the `lint` and `tests` checks are each green only when every one of their parts is green. A lint part takes stripes of upstream's own oxlint shard runner, the split upstream's CI uses on hosted runners: `core:k/n` and `extensions:k/n` are its core and plugin Programs, and `rest` is upstream's lint without those (the Control UI i18n check, the scripts Program and stylelint), together with our once-only checks. Three lint parts take upstream's test type-check, in parts of their own so a type error is named by its job: `types:k/3` runs `scripts/test-types.mjs --slice k/3`, which works out the test graphs of `check:test-types` (29 core test shards, the plugin test graph and four root partitions) that the change can affect and checks the k-th of three slices of them, through upstream's own runner with the `--ci-graphs-json` and `--concurrency 2` its hosted test-types jobs pass. Every part plans the same selection and `sliceTestTypes` in `gate-parts.mjs` deals it the same way in each, so every selected graph is checked in exactly one part: the graph whose test imports the built runtime dist (`agents-root`) takes `types:1/3` alone whenever the change reaches it, because upstream's runner builds that dist, about 6 minutes, before it checks any graph of its batch; every other selected graph goes, costliest first by its measured time (`TYPES_GRAPH_SECONDS`), to the least loaded of the other two slices, or of all three when `agents-root` is not selected. A part whose slice is empty checks nothing and says so. The split is there so the type-check never becomes the gate's slowest job: checking every graph in one part took 763 seconds on a hosted runner, longer than any other job of that run (the slowest, `tests (e2e)`, took 621). The change is the diff from where the commit left `main`, which on a pull request is the PR base; on a push to `main` the workflow names the commit `main` held before it (`NUCLEO_TYPES_BASE`), so a merge checks what it brought, and on the assembly host, where the commit is `main` itself, it is everything carried over the pin, which selects every graph. A graph is affected when its compiler file listing, upstream's own `tsgo --listFilesOnly`, names a changed file, which covers every file its tests import, transitively, data files they import included; the graph whose test imports the built runtime dist (`agents-root`) is also affected by any runtime or build source under `src`, `packages` or `scripts` that is not a test file, because no listing traces the dist back to its source. Documentation, Control UI styles and fork-owned files reach no graph, so a docs-only or distro-only change finishes in about a second without listing anything. Compiler configuration (any tsconfig, a `package.json`, the lockfile, a dependency patch, a declaration file, any root file), a deleted or renamed file, and the type-check tooling itself (ours, and every file upstream's runner loads) select every graph, as do a listing that fails and a listing that names a fork-owned file, which would end their neutrality. Upstream's own changed-path planner, `createChangedCiTypeCheckPlan`, uses the same listing but sends any path that is not TypeScript source to every graph, so a docs-only change would have checked all 34. Every types command is bounded by `TYPES_MS` in `gate-parts.mjs` and says so when it runs out of time. Measured on a 16-core work host with a cold compiler cache, against the 8.5 and 5.4 minutes of the two parts that checked every graph before: a docs-only change took under a second, a type error in one test file went red in 41 seconds, the 48 files of the activity history change took 349 seconds for 19 graphs, and every graph, which a tooling change selects, 14 minutes in one part, about 6 of them the typed runtime dist `agents-root` builds first. In three slices every graph took 367, 236 and 231 seconds, the first of them `agents-root` alone, and the activity history change 128, 145 and 119 seconds for its 19 graphs, planning included; a hosted runner took 651 seconds for the 839-second single part plus about 112 seconds of job setup, so the slowest slice comes to about 400 seconds there. Planning a change that needs the listing takes about 17 seconds. A tests part takes `node` for our own Node tests, `vitest:k/n` and `repo:k/n` for the k-th of n slices of the bare-Vitest and plain repository-runner files, and `e2e`, which prepares the E2E runtime once and runs every repository-runner E2E file on it, so only that part pays for the build. That preparation runs upstream's own list of setup commands but builds the runtime graph as JavaScript only, as upstream's CI does for the runtime its E2E readers use, and the AI package keeps its declarations; with declarations the runtime compile took 12 of the preparation's 13 minutes. `scripts/gate-parts.mjs` builds both job matrices from the manifest and refuses a list that leaves work out or runs it twice, and `validate-manifest.mjs` checks the same. A patch whose files land in several parts holds only when every one of them is green. With no part set, as on the assembly host, `lint` runs upstream's lint and then the same scoped test type-check, and `tests` runs in one process, as before.

**The image build keeps its layer cache in the registry, beside the image.** `nucleo.mjs build` reads and writes the `image.buildCache` reference in the same registry with every stage kept (`mode=max`), so the next build reuses the dependency install layers that the final image never holds. The cache used to live in the Actions cache, where exporting it took about 130 s of every build and each build's new layers filled the repository's cache quota, evicting the dependency caches the gate jobs restore. The build job also leaves the runner's preinstalled toolchains in place unless the disk starts short, and leaves the builder running at job end, because the runner is discarded either way.
