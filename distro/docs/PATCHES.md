# Patches we carry

One row per patch in `nucleo.json`, which is the machine-readable copy. Upstream numbers are pull requests on openclaw/openclaw; "ours" is distribution tooling or build work that has no upstream counterpart. A fix leaves the series once the release we pin includes it; performance work upstream does not want stays on purpose.

| #   | Upstream  | Branch                                 | Subject                                                                     |
| --- | --------- | -------------------------------------- | --------------------------------------------------------------------------- |
| 2   | #163964   | `fix/image-draft-snapshot`             | image drafts survive a temporary file disappearing                          |
| 4   | #148581   | `fix/openai-nano-platform-route`       | gpt-5.4-nano no longer rejects keys as incompatible                         |
| 7   | #161344   | `fix/lobster-llm-adapter-current`      | Lobster runs native LLM stages in embedded workflows                        |
| 9   | #162144   | `fix/catalog-startup-phase-trace`      | name the startup phase that overruns the catalog deadline                   |
| 12  | #150246   | `fix/e2e-built-runtime-typed`          | run the retry-after e2e against the built runtime                           |
| 14  | ours      | `fix/distro-not-upstream-source`       | the fork tooling tree is not scanned as upstream source                     |
| 15  | ours      | `fix/boundary-dts-timeout-knob`        | let a slow host raise the boundary dts timeout                              |
| 19  | ours      | `perf/oxlint-extension-chunk-size`     | let any host size serial plugin lint chunks                                 |
| 25  | #155959   | `nucleo/sqlite-snapshot-staging-reuse` | reuse one staging directory across snapshot retries                         |
| 27  | ours      | `nucleo/docker-build-step-cache`       | keep build-all's step cache across image builds                             |
| 28  | ours      | `nucleo/product-name`                  | show Núcleo as the product name people see                                  |
| 29  | ours      | `nucleo/update-source`                 | read update notices from Núcleo's own releases                              |
| 30  | ours      | `nucleo/claude-subscription-keeper`    | opt-in Claude CLI subscription credential keeper                            |
| 31  | ours      | `nucleo/product-build-metadata`        | persist the separate product version in image build metadata                |
| 32  | fork #138 | `nucleo/control-ui-product-version`    | show the product version in Control UI navigation                           |
| 35  | ours      | `nucleo/worker-task-observability`     | log every worker task's pool, queue wait and run time                       |
| 41  | ours      | `nucleo/attempt-session-store-target`  | read quota resume state from the run's own session store                    |
| 42  | ours      | `nucleo/bounded-transcript-loading`    | resume a long chat with one reconnect                                       |
| 48  | ours      | `nucleo/transcript-change-notices`     | never let a newer session notice erase one that says the transcript changed |
| 58  | ours      | `nucleo/release-notes-changed-patches` | name only the patches a dev release added, updated or removed               |
| 60  | fork #208 | `fix/busy-refusal-logs`                | log every busy refusal with the path, pool and limit that refused it        |
| 61  | fork #198 | `fix/197-cached-chat-first-bubble`     | find a known chat route in the saved roster before the handshake            |

## Retired when the pin moved to v2026.12.12

- Upstream now carries the fix: 3 (reconnect marker, openclaw#171528), 5 (model ref reason, openclaw#168009), 8 (cold Vitest worker, openclaw#210849), 10 (cron ack budget, openclaw#183131), 11 (orphan retry timer, test removed by openclaw#185730), 26 (config republish, openclaw#155300), 33 (quiet page resume, openclaw#167031), 54 (bundled plugin host identity, openclaw#163639), 24 (WAL timer stub and Vitest cache hook types, fixed in 12.12), 59 (restart authorization at signal time, upstream run-loop-signals.ts).
- Superseded by an upstream redesign: 6 (exec completions now arrive as durable owed-exec followup turns), 36, 37, 40, 44, 45, 46, 47, 52, 57 (history and model-context reads moved to separate worker lanes; no Doctor on container activation; foreground chat bootstrap already first).
- Built on code 12.12 removed, and NOT replicated upstream, so they are follow-ups to rebuild on 12.12: 38 (busy-turn Retry/Cancel), 53 (three-page chat history memory window), 36's read start budget and read sharing, 39 and 49 (gateway-versus-network slow line and catching-up status), 56 (holding background reads on non-chat routes), 51 (config.get by section). 34, 43, 50 and 55 relied on the fork's saved navigation table, which 12.12 replaces with navigation columns on transcript_events.

## How a patch is carried

1. Write it on a topic branch cut from the pinned release tag, never from upstream `main`. `sync` reports `authored_off_pin`, and 0 is the healthy number.
2. If it fixes upstream, open it upstream as an issue and a pull request from a topic branch against their `main`, and backport it onto the pin on its own branch here.
3. Add it to the manifest with its upstream number, the feature or fix it exists for, and the tests that prove it, so its status is a lookup rather than a memory.
4. Run the chain. A patch is accepted on its feature or fix, never on its diff being present.

## Carried and left to upstream

`sync` writes a decision line for every commit it replays. A commit is skipped when replaying it produces an empty change, which means upstream already has it, and a conflict is resolved in our favour only where upstream's copy does not already contain the change.
