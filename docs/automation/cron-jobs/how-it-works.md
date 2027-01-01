---
doc-schema-version: 1
summary: "Automation runtime model, run lifecycle, and promoting a repeated job into a schedule"
read_when:
  - Deciding whether automations fit a scheduled workload
  - Debugging run lifecycle, catch-up, or restarts
  - Turning a repeated request into a stored schedule
title: "How automations work"
sidebarTitle: "How they work"
---

How the Gateway runs a scheduled job, what happens after a restart, and how a repeated request becomes a schedule. Part of the [Automations](/automation/cron-jobs) guide.

## How automations work

Automations run inside the Gateway, so the Gateway must be running for schedules to fire. Jobs and run history survive restarts.

**Starting**

- A run-now request that targets the requesting conversation starts after that turn ends.
- A job targeting `session:<key>` waits until that conversation is idle.
- Up to eight jobs run at once, or up to 16 if at least 1 GiB of memory is free. More due jobs wait. A provider rate limit or overload can lower the limit for that provider's jobs until it recovers.
- A job that cannot start yet retries after 30 seconds, then at growing intervals up to five minutes. The Automations page shows the reason and next retry, and warns after five attempts.
- An automation uses the current Gateway access of the person who requested it. If its owner no longer exists, it does not run.

**While running**

- Edits and config reloads apply to the next run.
- Pressing Stop, or removing or disabling the job from another turn, cancels the active run. So does [lowering the role](/concepts/multi-user#lowering-someones-role) of the person it runs as. A running automation can remove itself and still finish its reply.
- Set the time limit with `--timeout-seconds`. The defaults are 60 minutes for isolated agent turns, 10 minutes for commands, and 5 minutes for scripts. The limit covers setup, execution, and delivery. If a job that reports to a webhook runs out of time, it can stay active for up to 10 more seconds to send that failure. The limit is separate from `agents.defaults.timeoutSeconds` (default 48 hours), which applies to each model attempt.

**Afterwards**

- Agent, command, and script jobs write their result once into the chat or topic that receives it. See [Automation delivery](/automation/cron-jobs/delivery).
- One-shot jobs (`--at`) are deleted after success. If a required delivery failed or is unknown, the job stays, disabled, so you can inspect it. Pass `--keep-after-run` to keep successful jobs too.
- When the Gateway starts, overdue agent jobs are rescheduled instead of run at once. Set `cron.skipMissedJobs` to skip missed recurring slots.
- When webhook notices are overdue, each run takes the oldest ones that fit. A one-shot watcher stays disabled with notices left; change it to a repeating schedule and enable it to receive them. Disabling or removing a job discards its waiting notices.

If you drive `openclaw agent` from system cron or another external scheduler, add a hard-kill escalation, for example `timeout -k 60 600 openclaw agent ...`, or a systemd `SIGTERM` stop signal with `TimeoutStopSec`. Reusing a `--run-id` while the original run is active reports it as in-flight instead of starting a second run.

<AccordionGroup>
  <Accordion title="Isolated run hardening">
    - Browser tabs, processes, and MCP servers opened by an isolated run are closed when it ends.
    - An isolated run waits for its spawned subagents. It receives a background command's result only through `sessions_yield`. Read commands still running at the end with `process log`; `deleteAfterRun` stops them. After the run ends, new turns on its session are refused with `cron run has ended; inspect the result in its run record`.
    - An isolated run can read the scheduler status, its own job, and its own history, and can remove only its own job.
    - If the first result is only an interim status such as `on it`, OpenClaw asks once more for the real result. Usage totals include both prompts.
    - A denied command (`SYSTEM_RUN_DENIED` or `INVALID_REQUEST`) or an agent failure with no reply is reported as a failed run.
    - `cron: agent setup timed out before runner start` means the agent did not finish preparing in time. `cron: agent run stalled before execution start` means it stalled just after. Check run history for a later attempt and use `openclaw logs --follow` for the last phase.

  </Accordion>
  <Accordion title="Run reconciliation">
    <a id="task-reconciliation" />

    After a Gateway restart:

    | Interrupted run                                                          | What happens                                                                                                  |
    | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
    | It had already finished                                                  | The result is restored. Nothing runs or sends again.                                                         |
    | Detached agent run, graceful restart                                     | It resumes its session once, with its remaining time.                                                        |
    | Scheduled agent turn, crash before delivery                              | It gets one automatic retry, one-shots included. Tool actions from the first attempt can happen twice.       |
    | Command, script, event, or process-exit job, or delivery may have started | It is not retried. History shows it as interrupted with delivery **Unknown**.                                |
    | Manual run                                                               | It is not retried. The job's next scheduled run is kept.                                                     |

    Check history and the recipient before you retry an interrupted run yourself.

    Stopping a running isolated job, or deleting or resetting its session, cancels the run. It is recorded as an error with no alert or retry. A recurring job keeps its next run; a one-shot ends.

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

## Promoting a repeated job into an automation

When you ask for much the same job several times, the agent offers to turn it into a schedule. You already know what the output looks like before it starts arriving. The agent checks for an existing job first. It makes the offer only when its automations tool includes `list`, `add`, `run`, and `remove`.

The confirmation restates the schedule and task in plain words, for example: "Every weekday at 07:00 Europe/Vienna, I summarize overnight updates and post them here." Confirm that sentence, not a cron expression.

On confirmation the agent:

1. Creates the job, enabled, delivering to the conversation where you asked.
2. Runs it once as a visible test in that conversation.
3. Removes the job and tells you if the test fails.
