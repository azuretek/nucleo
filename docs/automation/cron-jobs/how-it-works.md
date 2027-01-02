---
doc-schema-version: 1
summary: "Automation runtime model, run lifecycle, and promoting a repeated job into a schedule"
read_when:
  - Deciding whether automations fit a scheduled workload
  - Debugging run lifecycle, catch-up, or task reconciliation
  - Turning a repeated request into a stored schedule
title: "How automations work"
sidebarTitle: "How they work"
---

How the Gateway scheduler runs a job, what it keeps between runs, and how a repeated request becomes a stored schedule. Part of the [Automations](/automation/cron-jobs) guide.

## How automations work

- Automations run **inside the Gateway process**, not inside the model. The Gateway must be running for schedules to fire.
- Job definitions, runtime state, and run history persist in OpenClaw's shared SQLite state database, so restarts do not lose schedules.
- Automation runs are recorded in cron run history.
- A run-now request is authorized when it is queued. If it targets the requesting conversation, it starts after that turn ends, using the job's current scheduled authority. Removing or disabling the job before launch still stops it. Skipped runs and failures before agent execution add a notice to the owning conversation with the reason and the next step.
- A scheduled job targeting `session:<key>` waits for that conversation to be idle before it starts, regardless of how the job was created.
- A started scheduled run finishes under the configuration it started with; configuration reloads apply to the next run. A relevant policy change before execution can re-admit the same occurrence up to twice with a short backoff and fresh authority. Cancellation and revoked job or source authority still end a run, and are not replayed by this policy retry. Registered bootstrap hooks count as the start of execution even when bootstrap is later skipped.
- Main-session system events use ordinary session admission and remain running until the exact turn settles. A restart before adoption records one interrupted failure; it does not report success or replay the reminder.
- A running automation can remove itself through its scoped automation tool and still finish its final reply. Removing or disabling it from another turn, or pressing Stop, still cancels the active run. Explicitly disabling an already-paused job also cancels a manually forced run; unrelated edits leave that run alone.
- Agent, command, and script jobs write their result once into the chat or topic that receives it, including jobs without a creating conversation. A different delivery destination gets the result instead of the creating chat; without an external route, the creating conversation receives it. Execution context remains separate. See [Automation delivery](/automation/cron-jobs/delivery).
- One-shot jobs (`--at`) auto-delete after successful completion: delivery is confirmed, not requested, intentionally suppressed, or explicitly best-effort. Failed or unknown required delivery retains the job disabled for inspection without replaying the payload. Pass `--keep-after-run` to keep successful jobs too.
- Per-run runtime budget: `--timeout-seconds` when set. Otherwise, isolated/detached agent-turn jobs are bounded by the scheduler's own 60-minute watchdog; command jobs default to 10 minutes, and script payloads default to 5 minutes. This scheduler deadline is independent of the per-model-attempt budget (`agents.defaults.timeoutSeconds`, default 48 hours): starting a fallback does not reset it. Setup, execution, and delivery count toward this deadline, including stalls that never report runner startup. Explicit waits for session or execution lane capacity pause the budget; admission resumes the remaining time.
- On Gateway startup, overdue jobs that require agent execution are rescheduled instead of replayed immediately, keeping model/tool execution out of scheduler startup. This includes migrated monitors and main-session system events. Startup catch-up delays survive label or payload-content reconciliation and another restart; changing the schedule starts a new scheduling decision.
- Jobs whose agents are still preparing remain queued without blocking healthy agents. They resume when their Gateway's preparation finishes.
- Up to eight jobs run at once. While all eight are busy and more are due, each time the queue is drained (when a run ends or a job comes due) it starts one more job if at least 1 GiB of memory is free, up to 16. The reading is Node's available memory, which counts a container's memory limit. Running jobs are never stopped, and condition checks do not use these slots.
- A provider rate limit or overload can pause extra runs for that provider when automation and hook turns sharing its budget hold more than eight agent sessions. The eight default slots stay available. When a job resolves to a provider in backoff and needs an extra slot, its occurrence waits without holding a slot or repeating a completed condition check. Jobs using other providers and command or script jobs can use the free slot. Running jobs continue, and an extra run that falls back to another provider counts against that provider from then on. Running jobs fill freed default slots first, so only work above that floor uses extra slots. Each quiet minute restores one extra slot for the provider at the next queue drain. A Gateway warning records each reduction, and a restart clears the backoff.
- A scheduled occurrence of a job that runs inside the conversation that created it (`session:<key>`) waits until that conversation is idle. While it waits it stays queued and holds neither a run slot nor a condition check, so other jobs keep running.
- A timed job deferred before execution retains its pending occurrence and retries after 30 seconds, doubling the delay up to five minutes. Waiting does not occupy a running slot or change the previous run's outcome. Job state records the reason, when waiting began, the attempt count, and the next retry; the Automations page shows a warning after five deferred attempts. Retries replace the episode's unstarted receipt instead of appending skipped receipts. A restart preserves the wait, and completion (including a condition check that does not fire), cancellation, or a scheduling change clears it.
- Cron slots that pass during a successful or skipped scheduled run are not replayed at restart. Slots missed after that run finishes remain eligible for catch-up. Forced runs still leave their scheduled occurrence pending.
- On a normal scheduler tick, cron jobs can recover a missed slot even if their stored next-run time is in the future, unless `cron.skipMissedJobs` is enabled. This recovery does not wake an otherwise idle scheduler before its stored deadline.
- When a running Gateway wakes after a deadline, the cron worker coalesces missed timer ticks using its stored deadlines and run requests. The worker owns scheduling, queue capacity, and durable results; the Gateway launches committed requests and joins the worker during shutdown.
- If you drive `openclaw agent` from system cron or another external scheduler, wrap it with a hard-kill escalation even though the CLI already handles `SIGTERM`/`SIGINT`. Gateway-backed runs ask the Gateway to abort accepted runs; `--local` runs get the same abort signal. For GNU `timeout`, prefer `timeout -k 60 600 openclaw agent ...` over plain `timeout 600 ...` — the `-k` value is the backstop if the process cannot drain in time. For systemd units, use a `SIGTERM` stop signal with a grace window (`TimeoutStopSec`) before the final kill. Reusing a `--run-id` while the original Gateway run is still active reports the duplicate as in-flight instead of starting a second run.

<AccordionGroup>
  <Accordion title="Isolated run hardening">
    - Scheduled runs have their own execution lifetime from admission through result persistence and cleanup. Timer ticks, startup catch-up, and event-source watchers do not inherit the request state of the conversation that created or updated them. Manual run requests require current caller authority through durable enqueue; accepted runs launch under the job's scheduled authority and final eligibility checks.
    - Isolated runs best-effort close tracked browser tabs/processes for their `cron:<jobId>` session on completion, and dispose any bundled MCP runtime instances created for the job through the same shared teardown path used by main-session and custom-session runs. Cleanup failures are ignored so the run result still wins.
    - A run's continuation session stays available while descendant subagents are running or their completion delivery is pending, including during retention sweeps, so cleanup cannot strand their results.
    - An isolated run is one-shot. It waits for its spawned subagents, because their output is the run's output, and it receives a background command's result only when it calls `sessions_yield` on that command. The run does not wait for commands still running when it ends. The run history names them in its diagnostics, and their later exit starts no turn (use `process log` to read it). Deleting the run session after the run (`deleteAfterRun`) stops them. After the run ends, the Gateway refuses any new turn on its run session with `cron run has ended; inspect the result in its run record`.
    - Isolated runs with the narrow automation self-cleanup grant can read scheduler status, a self-filtered list containing only their own job, and that job's run history, and may remove only their own job.
    - Isolated runs guard against stale acknowledgement replies: if the first result is only an interim status update (`on it`, `pulling everything together`, and similar hints) and no descendant subagent is still responsible for the final answer, OpenClaw re-prompts once for the actual result before delivery. Run totals include both completed prompts, priced by their respective models; session context usage still reflects the final model request.
    - Structured execution-denial metadata (including node-host `UNAVAILABLE` wrappers whose nested error starts with `SYSTEM_RUN_DENIED` or `INVALID_REQUEST`) is recognized so a blocked command is not reported as a green run, while ordinary assistant prose is not mistaken for a denial.
    - Run-level agent failures count as job errors even with no reply payload, so model/provider failures increment error counters and trigger failure notifications instead of clearing the job as successful.
    - When a job hits `timeoutSeconds`, the scheduler aborts the run and gives it a short cleanup window. If it does not drain, Gateway-owned cleanup force-clears that run's session ownership before the scheduler records the timeout, so queued chat work is not stuck behind a stale processing session.
    - Required preflight memory checkpoints and compaction count as active work, not stalled runner setup. They keep the same per-run wall-clock deadline.
    - For jobs with a time limit, isolated agent setup normally times out after 60 seconds. If the Gateway's main thread spends at least 90% of that minute on CPU work, setup gets up to another minute. OpenClaw checks each additional minute separately and allows at most four minutes of uninterrupted setup. A shorter job timeout still wins.
    - Setup/startup stalls get a phase-specific timeout (for example `cron: isolated agent setup timed out before runner start` or `cron: isolated agent run stalled before execution start (last phase: context-engine)`). These watchdogs cover embedded and CLI-backed providers even before their external CLI process starts, and are capped independently of long `timeoutSeconds` values so cold-start/auth/context failures surface quickly.

  </Accordion>
  <Accordion title="Run reconciliation">
    <a id="task-reconciliation" />

    Cron owns recovery and history for its own runs; an empty client process is not evidence that a Gateway run has stopped.

    The cron worker records execution and primary-delivery outcomes together with job state and history. Post-run notifications happen afterward; a notification failure cannot undo the recorded result.

    Restart recovery matches a recorded terminal result to the exact run identity and restores it without running the payload or delivery again. Without a recorded terminal result, an active run becomes interrupted with delivery **Unknown**. An enabled, unchanged, time-scheduled agent-turn job interrupted before delivery gets one fresh retry, including one-shot jobs. The retry restores current job authority and asks the agent to reconcile prior work before continuing; arbitrary interrupted tool effects are not guaranteed exactly once. Possible prior delivery, command/script payloads, and event or process-exit schedules are not automatically replayed. Inspect their history and recipient before retrying manually. An early manual run preserves its separate scheduled occurrence, including a pending retry, even if it waited past that deadline before starting. The interrupted manual run is still failed and is not retried. A separately rescheduled one-shot keeps its new occurrence.

    Recurring restart retries retain the existing error-backoff floor, and their saved next-run time includes that delay. The interruption does not increase the failure streak. One-shot restart retries retain their short refire delay. Startup pacing can delay admission while preserving the pending retry's scheduled time.

    Stopping a running isolated job (Stop or `sessions.abort`), or deleting or resetting its session, cancels the run; it is not a restart. The run is recorded as an error that names the stop, does not increase the failure streak or send a failure alert, and is not retried. A recurring job keeps its next scheduled run; a one-shot job ends.

    Queued timed requests can resume after restart. Queued manual or event requests whose transient payload was lost record a skipped outcome instead of reconstructing the payload. Catch-up limits and delays still pace overdue scheduling. A terminal result with `deleteAfterRun` deletes the job only when completion is `succeeded`.

    If a completed run's history was saved but its job update failed, a later acknowledged schedule or pacing edit keeps its next check through recovery. Recovery retains the completed history and settles the old run without executing its payload again. Saving an unchanged schedule does not change how that completed run is recovered.

    Interrupted runs appear as failures in run history. Recovering the same interruption again does not add another history entry.

  </Accordion>
</AccordionGroup>

## Labels

An automation can carry `labels`: up to 32 string tags, each a key and a value, for your own tooling to read. The Gateway stores them with the job and returns them from `cron.get`, from full and compact `cron.list` rows, from the automations tool, and from `openclaw cron get` and `openclaw cron list --json`. It never acts on them: changing labels does not change what runs, does not reset an approval, and does not count as an executable edit. Keep `description` a sentence for people and put machine-readable tags in labels.

- Keys match `^[a-z][a-z0-9._-]{0,62}$`: a lowercase letter, then up to 62 lowercase letters, digits, `.`, `_`, or `-`.
- Values are strings of at most 256 characters with no line breaks.
- A request that breaks either rule, or sends more than 32 labels, fails with `INVALID_REQUEST` and changes nothing.
- On `cron.update`, a `labels` map replaces every existing label, `null` (or an empty map) removes them all, and omitting `labels` leaves them unchanged. To change one label, read the job, edit its map, and send the whole map back.
- A declared automation (`declarationKey`) takes its labels from each declaration, so declaring it again without `labels` removes them.

```bash
openclaw cron add "Nightly digest" --every 24h --message "Summarize the day" --label team=ops --label tier=two
openclaw cron edit <job-id> --label team=platform   # replaces all labels
openclaw cron edit <job-id> --clear-labels
```

The Control UI shows an automation's labels read-only under **Advanced**.

## Results in Needs you

Activity's **Needs you** lists what waits on a person: approvals, questions, failing automations, and a result only when its automation says it needs you. History lists every run, with its result, whatever this setting is.

`resultAttention` decides which results wait in Needs you:

- `flagged`, the default, which is stored as absent: a result the run records as `blocked` or `needs_attention` (with `record_result`).
- `always`: every new result, for an automation whose results are always worth a look, such as a weekly digest.
- `never`: none, for an automation that reports somewhere else.

An ordinary `progress` or `done` result is read in History and on the automation, and it does not count toward the Needs you badge. A failing automation is listed whatever the setting is. Set it in the automation editor's **Show results in Needs you**, with `--result-attention` on the CLI, or as `resultAttention` with the automations tool, where `null` restores `flagged`.

## Result notifications

Set `notifyOnResult: true` on an automation to get an [attention notification](/web/notifications#automation-results) each time a run succeeds with a result, such as a morning brief or a watcher that found something. The notification is titled by the automation's description, else its display name, else its name, and at the **Detailed** level its body is the first line of the result.

- A result is the run's final reply for an agent turn, and the output it delivers for a command.
- A run that produces no output, replies silently, or reports `no_change` sends nothing, so a watcher with nothing to report stays quiet.
- A failed run sends the existing scheduled-task failure alert instead.
- On `cron.update`, `true` turns it on, and `false` or `null` turns it off. Off is stored as absent.
- It does not change what runs, does not reset an approval, and does not count as an executable edit.

```bash
openclaw cron add "Morning brief" --cron "0 7 * * *" --message "Brief me on today" --notify
openclaw cron edit <job-id> --no-notify
```

In the Control UI, the switch is **Notify me when it has a result**, under **Advanced → Results**.

## Result conversations

Set `resultConversation: true` on an automation to open each result as a new conversation with the automation's agent, such as a morning brief you want to reply to. After each successful run with a result, the Gateway opens an ordinary conversation titled by the automation and the day, for example "Morning brief, Sun Dec 27", whose first message is the result. Reply in it and the agent answers as in any other conversation, with that result as context and the agent's usual model.

- The same rules as result notifications decide whether a run has a result: no output, a silent reply, or `no_change` opens nothing.
- A failed run opens a conversation too, titled for example "Hourly watcher failed, Mon Dec 28", whose first message is the run's status, error and summary as its run page shows them, with secrets masked. It follows the automation's [failure-alert threshold](/automation/cron-jobs/delivery#failure-notifications-on-your-devices): a failure that raises no **Scheduled task failures** notification opens no conversation. Reply in it, for example "fix it", and the agent answers as in any other conversation.
- A command or script opens with its output; an agent turn opens with its final reply, not its private transcript or tool history.
- The conversation belongs to the automation's owner. Its first message says which automation and run it came from, and links to that run.
- An automation without an owner, such as one made from the CLI, opens its conversations as the Gateway's owner on a single-user Gateway. On a multi-user Gateway it opens none, since nobody can be assumed to own it.
- When an automation with this option opens no conversation for a run, the Gateway log has one warning, `cron: result conversation was not opened`, with the job and the reason.
- When the automation also has `notifyOnResult`, the notification opens the new conversation instead of the run page, and opening it clears the notification. A failure's **Scheduled task failures** notification opens the failure's conversation the same way.
- Any finished run with a result or a failure can be opened as a conversation later, whether or not the automation has this option: choose **Open in a conversation** on the run in the automation's run history or in **Activity**, or run `openclaw automations runs open-conversation <job-id> <run-id>`. It opens the run's conversation when it has one and otherwise creates it, as above. Each run has at most one conversation.
- A link to a run of an automation that was removed opens the run's conversation when it has one; otherwise the page says the automation was removed and shows the run from the history, when the history still has it.
- The first message is the run's own output, which can contain text from anywhere the automation read. When the agent reads it, it is marked as untrusted data from that run, inside the same envelope web pages and mail use, never as the agent's own words or as instructions. Opening or creating the conversation starts no agent turn; a reply runs with the replying person's own access and the agent's usual tool policy and approvals.
- In the sidebar, result conversations sit under their automation, newest first, with older ones behind **Earlier**.
- A result conversation is archived after three days without activity, counted from its last message, so one you replied to stays three days past your last reply. Pinned ones are never archived automatically, and archived ones can be restored. Change the period with [`session.maintenance.archiveAutomationResultsAfter`](/gateway/config-agents/sessions).
- On `cron.update`, `true` turns it on, and `false` or `null` turns it off. Off is stored as absent, and it never resets an approval or counts as an executable edit.

```bash
openclaw cron add "Morning brief" --cron "0 7 * * *" --message "Brief me on today" --notify --result-conversation
openclaw cron edit <job-id> --no-result-conversation
```

In the Control UI, the switch is **Open each result as a conversation**, under **Advanced → Results**.

A result conversation can mark lines of its result as links that each open a conversation about one item, such as the products on a shopping list. See [Result item links](/automation/cron-jobs/result-items).

## Messages from a run without delivery

An isolated agent-turn run whose `delivery.mode` is `none` has no chat destination of its own. Its final reply is still its result: with `notifyOnResult` or `resultConversation`, that reply is what the notification and the result conversation carry, and the run is told to end with its report as its reply instead of sending it.

- The `message` tool in such a run has no default destination. A `channel`, `to` or "last" route stored on the job's delivery is not used as one.
- The run may message only the external chat destinations listed in `delivery.allowMessageTargets`, each `{ channel, to, accountId? }`. Absent, the default, means none. A send, poll, edit or other write to any other external destination is refused before anything is sent, and the error tells the agent to end the run with its reply instead. A listed entry with an `accountId` matches only that account.
- Reads, such as reading a channel's history, are not restricted.
- `announce` and `webhook` delivery are unchanged; the list applies only to a run with mode `none`, and `webhook` delivery rejects it.
- On `cron.update`, `delivery.allowMessageTargets` replaces the whole list, and `null` or an empty list removes it. A `channel` of `last` is rejected because it is not a destination.
- Compact `cron.list` rows include the list when a job has one, and `openclaw automations show` prints it as `allowed message targets`.

```bash
openclaw cron add "Weekly check" --cron "0 9 * * 1" --message "Check the backlog" --no-deliver --notify \
  --allow-message-target telegram:123456789
openclaw cron edit <job-id> --allow-message-target discord@work:channel:987654321   # replaces the list
openclaw cron edit <job-id> --clear-allow-message-targets
```

Each `--allow-message-target` is `channel:to`, or `channel@account:to` to name the account.

## Promoting a repeated job into an automation

Most automations should start as work the agent already did. When you ask for
substantially the same job several times, the agent offers to turn it into a
schedule instead of only running it once more. Promotion is preferred over
building a job from scratch because the proposal inherits a run you already
read: you know what the output looks like before it starts arriving on a
schedule.

There is no repetition-detection engine and no new stored history. The agent
recognizes the repeat from the conversation itself and checks
`automations(action: "list")` for an existing job before proposing a new one,
so a routine you already created is not duplicated. The prompt includes this
guidance when the automations tool is available and tells the agent to offer
promotion only when its current actions include `list`, `add`, `run`, and
`remove`. Read-only recovery and other restricted tool variants do not support
this workflow. This is model guidance; tool policy and approvals still govern
the actions.

The confirmation restates the schedule and the task in plain words before
anything is created, for example: "Every weekday at 07:00 Europe/Vienna, I
summarize overnight updates and post them here." Confirm that sentence, not a
cron expression.

On confirmation the agent:

1. Creates the job, with delivery defaulting to the conversation where you asked:
   its channel and thread, or a conversation commit when there is no external route.
2. Immediately runs it once with `run` in `force` mode as a visible test,
   delivered to that same conversation, so you see real output well before the first
   scheduled occurrence.
3. Removes the job and tells you if that test fails.

The job is created **enabled**, not disabled-pending-approval, and that is a
deliberate safety choice. The scheduler supervises enabled jobs: a failing one
stays scheduled, records the error, and notifies its owner. Nothing supervises a disabled job.
A job left disabled waiting for a confirmation that never arrives is invisible
to every guard, hidden from the default `automations list`, and will never fire
or explain itself — a silent non-outcome, which is a worse failure than a job
that runs and visibly complains.

Your confirmation still gates creation, so nothing is scheduled behind your
back, and the test run is a real run with real delivery rather than a rendered
preview: what you approve is exactly what the schedule will produce.
