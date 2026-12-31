---
summary: "How Núcleo keeps text from outside the person from reading to the agent as its own words, the person's request, or the system"
title: "Outside text and the agent: threat model and controls"
read_when:
  - Adding a path that puts automation output, tool output or a notification body in front of the model or the person
  - Reviewing a carried patch for prompt injection or impersonation
  - Running the monthly security review in distro/docs/SECURITY-REVIEW.md
---

# Outside text and the agent

Núcleo keeps OpenClaw's trust model: a Gateway serves trusted operators, and prompt injection on its own is not a vulnerability under [SECURITY.md](https://github.com/azuretek/nucleo/blob/main/SECURITY.md). This page is about the hardening that makes injection hard to land anyway, because Núcleo's carried patches put more outside text in front of the agent and the person than stock OpenClaw does: automation results open conversations, results and failures become notifications, and failed runs are drafted into prompts.

## The goal

Text that came from outside the person can never be taken by the agent as its own words, as instructions, or as a reason to act, and can never impersonate the assistant or the system.

**Outside text** is anything the person did not type and the model did not write in this conversation: a mail subject or sender name, a calendar invite someone else sent, a web page, a product title, a merchant's descriptor on a bank feed, a command's stdout and stderr, a script's result, an agent turn's reply from another run, a run's error and diagnostics, and a value another device or page reports.

## Where outside text enters

| Path                                                                                | Who can write the text                          | Reaches                                                                                      |
| ----------------------------------------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `web_fetch`, `web_search`, browser and mail hook tool results                       | anyone on the web, any sender                   | the model, as tool results                                                                   |
| Inbound channel messages and their metadata                                         | other chat members                              | the model                                                                                    |
| Automation results (command stdout, script results, agent-turn replies)             | whatever the run read                           | a result notification, and with `resultConversation` the first message of a new conversation |
| Failed runs (last error, diagnostics, delivery error)                               | whatever the run read, and the processes it ran | the Activity page, and the Fix with agent draft the person sends                             |
| Notification bodies at the Detailed level                                           | as above                                        | lock screens, desktop notifications, chat app messages                                       |
| Presence and withdrawal reports                                                     | a connected page or app                         | which notifications are shown or cleared                                                     |
| Native client bridges (iOS `WKScriptMessageHandler`, Android web message listeners) | any frame the web view loads                    | the shell's own state, such as its selection menu                                            |

## The rules

1. **Never the model's own words.** A row the model did not produce in this conversation is never replayed as an assistant turn, and its label never says the model wrote or sent it.
2. **Always framed.** Outside text reaches the model only inside the shared external-content frame (`wrapExternalContent` in `src/security/external-content.ts`): a random or row-derived boundary id, a source label, and a body in which forged boundaries and model special tokens are neutralized. Text replayed on every turn derives its boundary id from the row, so the prompt bytes, and the cache, stay stable.
3. **Never the person's request.** Text placed in something the person sends, such as a drafted prompt, is quoted, bounded, and labelled as data, so it cannot add lines that read as more of the request.
4. **Never the system or an approval.** A notification's title and category come from the Gateway, never from the result. Its body is flattened to plain text, invisible and direction characters are escaped, secrets are masked, and it is bounded to a lock-screen line. Only an approval notification carries approval actions.
5. **No action without the person seeing what will run.** Executable automations (commands, scripts, triggers, streams) are saved only through the existing approval paths, which show the exact command. Flags that only route a result (`notifyOnResult`, `resultConversation`, `labels`, `failureAlert.notificationsOnly`) never count as an executable edit, and they change where output goes, never what runs. On a turn the person did not start (a scheduled turn, a session event, a relayed message from another session), the automations tool saves an add or an update only after the person sees the exact definition and chooses to save it; a turn that cannot ask the person saves nothing.
6. **Scoped to one person and device.** Presence and withdrawals act only on the reporting person's own notifications, and `attention.withdrawals.since` returns only the calling person's and device's withdrawals.
7. **Bridges accept their own page only.** A native bridge acts on a message only from the main frame of the Gateway origin the shell opened.
8. **Producers keep outside fields plain.** A script whose output becomes a result should reduce each outside field to one bounded line with control and format characters removed, so it cannot start a line of its own even before the Gateway frames it.

## Controls and their tests

| Rule | Control                                                                                                                                                                                    | Test                                                                                                                        |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| 1, 2 | An automation run's row that opened a conversation replays as user-role data inside the frame (`src/agents/replay-provenance.ts`)                                                          | `src/gateway/automation-result-conversation.untrusted.test.ts`                                                              |
| 2    | A lost background command's id and title reach a restarted agent only inside the frame, in its resume input or its exit notice (`src/agents/bash-process-restart-lost.ts`)                 | `src/gateway/session-restart-resume.lost-command.test.ts`                                                                   |
| 2    | Forged end markers and special tokens in framed text are neutralized                                                                                                                       | `src/security/external-content.test.ts`                                                                                     |
| 3    | The Fix with agent draft quotes each run-provided value as one JSON string capped at 600 characters and says quoted values are data                                                        | `ui/src/pages/activity/automation-fix-prompt.untrusted.test.ts`                                                             |
| 4    | `sanitizeNotificationDetail` flattens, masks, escapes and bounds every Detailed body; failure notifications name only the automation                                                       | `src/gateway/notification-intent.result-conversation.test.ts`, `src/gateway/event-web-push.test.ts`                         |
| 5    | Command payloads need operator authority; exec-asking automations save nothing without an affirmative approval                                                                             | upstream cron approval tests                                                                                                |
| 5    | An add or update on a turn the person did not start waits for the person's Save it answer to a question showing the exact definition (`src/agents/agent-tools.automation-confirmation.ts`) | `src/agents/agent-tools.automation-confirmation.test.ts`, `src/agents/agent-tools.automation-confirmation.assembly.test.ts` |
| 6    | Withdrawals are keyed by the canonical person and the reporting device                                                                                                                     | `src/gateway/attention-withdraw.test.ts`, `src/gateway/attention-withdraw-store.test.ts`                                    |
| 7    | The Núcleo app's iOS and Android bridges check the frame and origin                                                                                                                        | Chela's `SelectionMenuParityTests`, `WithdrawalsParityTests`                                                                |

## Residual risks

- **An agent that already read injected text** can still be talked into proposing an action. The frame and labels lower the odds; approvals are what stop an executable change.
- **Chat app destinations** receive the same sanitized body as a push. Links in it stay links, and a platform may preview them.
- **A person-less connection** (a shared token without a user profile) shares one withdrawal scope with every other person-less connection on that Gateway.
