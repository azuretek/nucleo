# Testing and the gate

The gate runs two steps in order, and the image build follows a green gate. Upstream tests every release before publishing it, so the gate does not run upstream's full suite again; it tests what our patches change.

| step    | what it covers                                                                                                                                                                                                                                                                                           |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lint`  | The pinned lint script, including type-aware lint and package-boundary preparation, scoped to changed source paths as in upstream CI.                                                                                                                                                                    |
| `tests` | each carried patch's own tests, the ones its upstream PR adds or changes, listed as `tests` in its file under `distro/patches/`. Distro `*.test.mjs` files use Node's test runner; upstream tests use Vitest. A patch with no tests of its own names the step that exercises it in `buildSteps[].covers` |

The image build is the one compile of the tree. A compile error stops the chain there, before anything is published.

## Run it

- The whole gate: `node scripts/nucleo.mjs gate`, which runs the manifest steps in order, stops at the first failure, and writes a dated log under the manifest logs directory stamped GREEN or RED with the commit.
- One step alone: `node distro/scripts/nucleo.mjs gate lint`, or `node distro/scripts/patch-tests.mjs <checkout> [branch]`; add `--list` to check that every declared test resolves in the checkout without running any.
- `fix/distro-not-upstream-source` and `fix/boundary-dts-timeout-knob` execute duplicate-source fixture scanning and boundary preparation timeout fixtures. Image compilation does not cover these contracts.

## What the log is for

**A green log names exactly one commit.** A re-run of the gate is not evidence about an artifact, so a tag bump is refused without a log for that exact commit. That is the point of writing it down rather than watching a terminal.

## Rules

- **Never edit, skip or weaken an upstream test, and never raise a time limit, to get a green.** A red is a result: find what is slow or broken and fix that.
- **Patches that share a runner share one start of it.** Every bare-Vitest patch runs in one Vitest invocation and every repository-runner patch in one runner invocation, each listed file once; our Node tests keep one run per patch. A red shared run fails every patch it carries and is never rerun in subsets, and the step log names the failing test. A shared run is bounded by the ten minutes per patch its patches had between them, so sharing a start leaves the total limit unchanged.
- **The type-aware lint pass is memory hungry.** One worker was seen holding 5.3 GB resident on a guest with 6 GB. Give the host headroom, and keep the gate and an image build off the same host at the same time.
- **Read the executable owners.** The manifest names `lint` and `tests`; `package.json` owns the lint command. The upstream aggregate `check` is not a distro gate.
- **A coverage label is not a test.** A named image build covers Dockerfile changes, not script behavior or source trees excluded from production compilation.

## Measuring a start or restart

`scripts/restart-measure.sh` times a cold start and steady-state restarts of a gateway image against a copy of a real state home, on a host that is not serving anything. Run it when a change could move startup time, and on every new pin before it rolls, because the first start of an older state home on a new release also runs that release's database migrations.

1. **Export, never copy.** Make the copy's databases with `openclaw backup sqlite create --agent <id>` and `--global` into a private repository, then restore them into the copy with `scripts/sqlite-restore.sh <image> <copy-home> <repository>`. A copied live `.sqlite` file is not a consistent database.
2. **Carry the lock records.** Copy production's `.openclaw/tmp/` into the copy as well, because the gateway's lock records live there and the new pin's first start meets them. On the roll from 2026.9.8 to 2026.12.12 a record the old pin left behind refused that first start, and a rehearsal whose copy had left `tmp/` out never saw it. `restart-measure.sh` refuses a copy without the directory; create it empty only when production has none. A record of a holder that is still running costs the first start its heartbeat wait (about 95 s), which the gateway log names. When the first start is refused, clear the record as [UPGRADE.md](UPGRADE.md) step 5 describes, on the copy, and expect to do the same on the roll.
3. **Leave secrets out of the copy.** The script passes placeholders for the gateway's secret environment variables and runs the gateway on an internal Docker network with no route out, so channels and providers cannot connect. Leave session jars and credential stores out of the copied home.
4. **Run it niced, with the deadline it needs.** `nice -n 10 scripts/restart-measure.sh <image> <copy-home> <container-home> <results-dir> [restarts]`, where `<container-home>` is the home path the production container sees, because config paths are absolute. `MEASURE_CONFIG_PATH` names a config file other than `openclaw.json`, and `MEASURE_DEADLINE_S` bounds the whole run (default 5400).
5. **Read `summary.json`.** For each run it gives the seconds to the first `/healthz` answer, the first 200, the gateway's `http server listening` and `ready` lines, the five slowest startup phases, and every window of 1.5 s or more in which the port accepted a connection but did not answer. Phases nest, so an umbrella phase such as `process.bootstrap` includes the phases under it. On a restart the first 200 can come from the old process before it stops, so read `readyS` for the new one. The results directory ends with a `state` file reading `done` or `failed: <why>`.

Each run waits for the gateway's own `ready` line, not only a 200: on the 2026.12.12 pin `/healthz` answers about 45 s before startup finishes, so a 200 alone reads as up too early.
