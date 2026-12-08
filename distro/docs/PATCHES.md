# Patches we carry

One row per patch in `nucleo.json`, which is the machine-readable copy. Upstream numbers are pull requests on openclaw/openclaw; "ours" is distribution tooling or build work that has no upstream counterpart. A fix leaves the series once the release we pin includes it; performance work upstream does not want stays on purpose.

| #   | Upstream | Branch                                         | Subject                                                              |
| --- | -------- | ---------------------------------------------- | -------------------------------------------------------------------- |
| 2   | #163964  | `fix/image-draft-snapshot`                     | image drafts survive a temporary file disappearing                   |
| 3   | #151441  | `fix/chat-send-reserved-marker`                | chat.send after a reconnect is no longer rejected                    |
| 4   | #148581  | `fix/openai-nano-platform-route`               | gpt-5.4-nano no longer rejects keys as incompatible                  |
| 5   | #144745  | `fix/surface-model-ref-resolution-reason`      | config says why a model ref could not resolve                        |
| 6   | #152205  | `fix/exec-completion-steering`                 | background-exec completions steer into busy sessions                 |
| 7   | #161344  | `fix/lobster-llm-adapter-current`              | Lobster runs native LLM stages in embedded workflows                 |
| 8   | #162160  | `fix/gateway-startup-health-cold-worker-cache` | bound a cold Vitest worker build                                     |
| 9   | #162144  | `fix/catalog-startup-phase-trace`              | name the startup phase that overruns the catalog deadline            |
| 10  | #162132  | `fix/cron-forced-run-ack-budget`               | cron forced-run ack budget under load                                |
| 11  | #162126  | `fix/subagent-orphan-retry-timer`              | orphan-recovery restart when the retry timer is not yet scheduled    |
| 12  | #150246  | `fix/e2e-built-runtime-typed`                  | run the retry-after e2e against the built runtime                    |
| 14  | ours     | `fix/distro-not-upstream-source`               | the fork tooling tree is not scanned as upstream source              |
| 15  | ours     | `fix/boundary-dts-timeout-knob`                | let a slow host raise the boundary dts timeout                       |
| 19  | ours     | `perf/oxlint-extension-chunk-size`             | let any host size serial plugin lint chunks                          |
| 24  | ours     | `fix/typecheck-core-pin`                       | type the WAL timer stub and the Vitest project cache hook            |
| 25  | #155959  | `nucleo/sqlite-snapshot-staging-reuse`         | reuse one staging directory across snapshot retries                  |
| 26  | #155300  | `nucleo/session-projection-config-republish`   | stop a republished snapshot from invalidating session rows           |
| 27  | ours     | `nucleo/docker-build-step-cache`               | keep build-all's step cache across image builds                      |
| 28  | ours     | `nucleo/product-name`                          | show Núcleo as the product name people see                           |
| 29  | ours     | `nucleo/update-source`                         | read update notices from Núcleo's own releases                       |
| 30  | ours     | `nucleo/claude-subscription-keeper`            | opt-in Claude CLI subscription credential keeper                     |
| 31  | ours     | `nucleo/product-build-metadata`                | persist the separate product version in image metadata               |
| 33  | #167031  | `nucleo/quiet-page-resume`                     | preserve terminal connection state on page resume                    |
| 35  | ours     | `nucleo/worker-task-observability`             | log every worker task's pool, queue wait and run time                |
| 36  | ours     | `nucleo/history-fail-fast`                     | fail a busy history read fast and say why                            |
| 37  | ours     | `nucleo/background-noise`                      | keep background work off the foreground history worker               |
| 38  | ours     | `nucleo/failed-turn-retry-cancel`              | let the user retry or cancel a turn the server was too busy to start |
| 39  | ours     | `nucleo/control-ui-slow-status`                | tell the user whether the gateway or the network is slow             |
| 40  | ours     | `nucleo/cold-start-listen-early`               | answer starting during activation repairs, keep full scans out       |
| 41  | ours     | `nucleo/attempt-session-store-target`          | read quota resume state from the run's own session store             |
| 42  | ours     | `nucleo/bounded-transcript-loading`            | stop a busy turn at once and resume a long chat with one reconnect   |
| 44  | ours     | `nucleo/startup-fast-listen`                   | answer starting through every boot, skip finished transcript passes  |
| 45  | ours     | `nucleo/resume-maintenance-bounds`             | keep transcript maintenance, warming and tool reads off resume       |
| 46  | ours     | `nucleo/restart-steady-state`                  | reuse plugin setup answers whose inputs have not changed             |
| 47  | ours     | `nucleo/worker-memory`                         | retire idle worker isolates, keep transports out of session workers  |
| 48  | ours     | `nucleo/transcript-change-notices`             | keep a transcript-change notice when a newer notice follows it       |
| 49  | ours     | `nucleo/chat-sync-status`                      | say when a chat is catching up or busy, catch up on resume           |
| 50  | ours     | `nucleo/navigation-follows-moved-rows`         | saved branch navigation follows a moved transcript row               |
| 51  | ours     | `nucleo/config-get-sections`                   | read only the config sections the chat screen needs at boot          |
| 52  | ours     | `nucleo/chat-startup-first`                    | send the chat transcript request first after the handshake           |
| 53  | ours     | `perf/chat-history-window`                     | keep a fixed three-page history window while scrolling a long chat   |
| 54  | #163639  | `nucleo/bundled-source-host-identity`          | bundled TypeScript plugins load through the host loader, not copies  |
| 55  | ours     | `nucleo/navigation-restart-mark`               | check only rows written since the last navigation pass at start      |
| 56  | ours     | `nucleo/route-call-budgets`                    | each route loads only its first-screen calls, the rest after drawing |

## How a patch is carried

1. Write it on a topic branch cut from the pinned release tag, never from upstream `main`. `sync` reports `authored_off_pin`, and 0 is the healthy number.
2. If it fixes upstream, open it upstream as an issue and a pull request from a topic branch against their `main`, and backport it onto the pin on its own branch here.
3. Add it to the manifest with its upstream number, the feature or fix it exists for, and the tests that prove it, so its status is a lookup rather than a memory.
4. Run the chain. A patch is accepted on its feature or fix, never on its diff being present.

## Carried and left to upstream

`sync` writes a decision line for every commit it replays. A commit is skipped when replaying it produces an empty change, which means upstream already has it, and a conflict is resolved in our favour only where upstream's copy does not already contain the change.
