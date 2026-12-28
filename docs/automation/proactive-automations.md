---
doc-schema-version: 1
summary: "Set up a proactive automation: the Control UI setup guide, the agent path, each pattern, and how its choices map to automation fields"
read_when:
  - Setting up a daily brief, a watcher, a reminder or a recurring report
  - Asking the agent to create an automation for you
  - Checking which automation fields the setup guide writes
title: "Set up a proactive automation"
sidebarTitle: "Set up a proactive automation"
---

A proactive automation does something for you on a schedule and tells you when it has something to say: a brief every morning, a check that speaks up only when something changes, a reminder, a weekly report. You can set one up in two ways, and both end in an ordinary [automation](/automation/cron-jobs) that you can change later in the advanced editor:

- **The setup guide** in the Control UI asks five plain questions and creates it.
- **The agent** drafts it with you in a chat, shows you exactly what will run, and creates it after you say yes.

## The setup guide

Open **Activity**, **Watching** (or the **Automations** sidebar, or the empty Automations page) and choose **Set up an automation**. **New automation** beside it still opens the advanced editor with every setting.

<Steps>
  <Step title="Pick a pattern">
    Daily brief or digest, Watch for a change, Reminder, Recurring report, or Start from scratch. Start from scratch opens the advanced editor.
  </Step>
  <Step title="Say what it should do">
    Write the instruction in your own words. Each pattern shows what to include and a few examples you can start from. The optional name is the title you see on Activity, Watching and in its notifications; leave it empty and the automation is named from the instruction. Not sure how to put it? **Set this up with the agent** (below) takes what you have written into a new chat.
  </Step>
  <Step title="Choose when">
    Every day at a time, weekdays at a time, once a week, every few hours, or on a date. Times are in this device's time zone and keep their local time across daylight saving changes. The guide shows when the first run will be.
  </Step>
  <Step title="Choose how you hear about it">
    The pattern sets sensible defaults; change any of them:

    - **Notify me when it has a result**: a notification on your devices, titled with the automation's name.
    - **Open each result as a conversation**: each result becomes a conversation you can reply to.
    - **Stay quiet when there is nothing new**: when nothing changed since the last run, it reports nothing and sends nothing.
    - **Notify me if it fails**: after how many failed runs in a row you hear about a failure, and how long to wait before telling you about the same failure again.

  </Step>
  <Step title="Review, try it, create">
    The review shows exactly what will be saved, the full instruction included. **Try it now** runs it once without saving it, then shows its output and the notification a real run would send. **Create** saves it. **Change more in the advanced editor** opens the editor with your choices filled in.
  </Step>
</Steps>

### Try it now

Try it now runs exactly what Create would save, once, and leaves nothing behind:

- It saves a turned-off copy named `Try: <name>` and labelled `setup.trial`, runs it once with **Run now**, and deletes it, whether the run worked or not. A turned-off copy never runs on its schedule.
- The copy has no delivery, no result notification, no result conversation and no failure alerts, so **the trial sends nothing**. To see the real notification on your devices, turn on **Also send me the notification** before trying.
- Its run stays in run history, like any run of a deleted automation.
- If the copy cannot be deleted (for example because the connection dropped), the guide names it; it is turned off, so delete it from Automations when convenient.

The trial uses the same permissions as creating the automation: if you can create it, you can try it, and nothing else.

## Patterns and their defaults

| Pattern               | Starts as              | Notify me | Conversation | Quiet when nothing is new      | Failure notifications          |
| --------------------- | ---------------------- | --------- | ------------ | ------------------------------ | ------------------------------ |
| Daily brief or digest | Every day at 7:00      | On        | On           | Off: it always sends the brief | After 1 failed run             |
| Watch for a change    | Every hour             | On        | On           | On                             | After 2 failed runs in a row   |
| Reminder              | Tomorrow at 9:00, once | On        | On           | Off                            | Every failed run (the default) |
| Recurring report      | Mondays at 9:00        | On        | On           | Off                            | Every failed run (the default) |

Every value is editable in the guide and, afterwards, in the advanced editor.

## How the choices map to automation fields

The guide fills the same form the advanced editor uses and saves it through the same request, so it writes only fields `cron.add` accepts:

| Guide choice                         | Automation field                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name                                 | `description`, the title Activity, Watching and notifications show                                                                                                                                                                                                                                                                                                                                 |
| Pattern                              | `labels["setup.pattern"]`: `brief`, `watch`, `reminder` or `report`                                                                                                                                                                                                                                                                                                                                |
| Instruction                          | `payload: { kind: "agentTurn", message }`, run in its own session (`sessionTarget: "isolated"`)                                                                                                                                                                                                                                                                                                    |
| Stay quiet when there is nothing new | A closing line in `payload.message`: on, "Only report what is new or changed since the last run. If nothing is new, there is nothing to report: stay quiet."; off, "Always reply with the full result, even when nothing changed since the last run." Every unattended run already treats a quiet reply or a `no_change` result as nothing to tell you, so no notification or conversation follows |
| Every day, weekdays, once a week     | `schedule: { kind: "cron", expr, tz, staggerMs: 0 }` in your time zone, for example `0 7 * * *` or `0 7 * * 1-5`                                                                                                                                                                                                                                                                                   |
| Every few hours                      | `schedule: { kind: "every", everyMs }`                                                                                                                                                                                                                                                                                                                                                             |
| On a date                            | `schedule: { kind: "at", at }` with the exact instant in your time zone, and `deleteAfterRun: true`                                                                                                                                                                                                                                                                                                |
| Notify me when it has a result       | `notifyOnResult: true`                                                                                                                                                                                                                                                                                                                                                                             |
| Open each result as a conversation   | `resultConversation: true`; how long result conversations stay before they are archived is the `session.maintenance.archiveAutomationResultsAfter` setting                                                                                                                                                                                                                                         |
| Notify me if it fails, after N       | `failureAlert: { after: N, notificationsOnly: true }`; **Never** is `failureAlert: false`; **Every failed run** leaves `failureAlert` unset                                                                                                                                                                                                                                                        |
| Then wait at least                   | `failureAlert.cooldownMs`                                                                                                                                                                                                                                                                                                                                                                          |
| (always)                             | `delivery: { mode: "none" }`: results reach you through notifications and conversations, not a chat message                                                                                                                                                                                                                                                                                        |

Item links (a result whose items each open their own conversation) are not part of the guide yet; when automations support them, the guide adds a switch after **Open each result as a conversation**.

The guide sets up agent instructions only. Commands and scripts run on the Gateway's host and need exec approval, so set them up through the agent or `openclaw automations add`.

## Set it up with the agent

**Set this up with the agent** in the guide's second step opens a new chat whose message box holds an unsent draft: the pattern, your description, your time zone, and the automation fields the guide's choices stand for. Edit it if you like, then send it. You can also simply ask in any chat, for example "set up a watcher that checks the project status page every hour and tells me when an incident starts".

The agent creates the automation with the `automations` tool (`action: "add"`). To give it the same defaults as the guide, it uses the job fields above; for a watcher:

```json5
{
  action: "add",
  job: {
    description: "Status page watcher",
    schedule: { kind: "every", everyMs: 3600000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: {
      kind: "agentTurn",
      message: "Check the project status page and tell me when an incident starts or ends.\n\nOnly report what is new or changed since the last run. If nothing is new, there is nothing to report: stay quiet.",
    },
    delivery: { mode: "none" },
    notifyOnResult: true,
    resultConversation: true,
    failureAlert: { after: 2, notificationsOnly: true },
    labels: { "setup.pattern": "watch" },
  },
}
```

A daily brief uses `schedule: { kind: "cron", expr: "0 7 * * *", tz: "<your time zone>", staggerMs: 0 }`, the "Always reply with the full result" closing line and `failureAlert: { after: 1, notificationsOnly: true }`; a reminder uses `schedule: { kind: "at", at: "<ISO time>" }` with `deleteAfterRun: true`; a report uses a weekly `cron` schedule. Reminders and reports leave `failureAlert` unset.

The agent gets no new permission from this. Its create goes through the automations tool's normal policy and approvals, exactly as any automation the agent makes, and the draft asks it to show you the schedule in your time zone, the full instruction and how you will hear about it, and to create it only after you say yes.

## Security considerations

- **Results are data, not instructions.** An automation's output comes from whatever it read: web pages, mail, other people's messages. The guide shows a trial's output as plain text labelled as output from the trial run, never as Markdown, HTML or a clickable link.
- **Notifications name their source and carry no links.** A result notification is titled with the automation's name. Its text is the result's first line, flattened, with secrets masked, control and invisible characters escaped, links replaced by `[link]` and the length bounded to one lock-screen line, so a result cannot pass for the assistant, Núcleo or an approval prompt. The trial's preview is built by the same rules.
- **A trial reaches nobody unless you ask.** See [Try it now](#try-it-now).
- **The agent path grants nothing.** The draft is unsent until you send it, and the agent's create needs the automations tool's normal policy and approvals. The draft asks the agent to show you exactly what will run and wait for your yes.

## Related

- [Automations](/automation/cron-jobs) and [how they work](/automation/cron-jobs/how-it-works)
- [Schedules](/automation/cron-jobs/schedules)
- [Delivery and failure alerts](/automation/cron-jobs/delivery)
