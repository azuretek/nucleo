---
summary: "Get OpenClaw notifications in your browser, the macOS app, and chat apps"
title: "Notifications"
read_when:
  - Enabling notifications from Settings
  - Troubleshooting browser or macOS notification permission
  - Comparing Control UI notifications with mobile push
  - Enabling browser alerts when another person mentions you
---

OpenClaw can notify you when something needs your attention, such as an approval request or a finished reply. Set this up in **Settings → Notifications**.

| Where                                            | What you get                                              |
| ------------------------------------------------ | --------------------------------------------------------- |
| Supported browser or installed Control UI        | Browser push for approvals and the categories you turn on |
| OpenClaw macOS app                               | Native macOS notifications                                |
| [Chat apps](#receive-notifications-in-chat-apps) | Direct messages in the chat apps linked to your profile   |
| Browser without push support                     | Status only                                               |

The iOS and Android apps have their own push. See [iOS](/platforms/ios) and [Nodes](/nodes).

## Enable browser notifications

The Control UI asks for permission the first time you send a chat message. To enable or repair notifications yourself:

1. Open the Control UI and check that it is connected to the Gateway.
2. Open **Settings → Notifications** and select **Enable notifications**.
3. Allow notifications when the browser asks.
4. Select **Test all browsers**. The test goes to every registered browser that has access, including other people's browsers.

You need `operator.write` access. **Unsubscribe** stops notifications in this browser.

**iPhone and iPad.** Install the Control UI with **Share → Add to Home Screen**, then open the installed app. A normal Safari tab cannot receive push.

**Network.** The Gateway sends push directly to your browser vendor's push service, through its HTTP proxy if one is configured (`NODE_USE_ENV_PROXY` or the managed proxy). It refuses push endpoints on loopback, private, and link-local addresses, but allows the `198.18.0.0/15` range that fake-IP proxies use.

**Access.** The Gateway checks your current access before each notification. If your access is revoked, notifications stop. A browser that connects through OpenClaw ID stops when its device or access is removed, or when OpenClaw ID is turned off.

### Choose what reaches each device

- **Account defaults** apply to all your devices.
- **This browser or app** can mute this device, add a source label, or override single categories.

| Setting          | Notes                                                                                                                                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Approvals        | On by default.                                                                                                                                                                                    |
| Account security | On by default. See [OpenClaw ID owner alerts](#openclaw-id-owner-alerts).                                                                                                                         |
| Other categories | Off by default: **Agent finished**, agent questions, **Someone mentions me**, and **Scheduled task failures**.                                                                                    |
| Quiet hours      | Notifications in this period are dropped, not sent later.                                                                                                                                         |
| **Agents**       | **All agents** includes agents you add later. **Specific agents** does not. **Use account default** on a device follows later account changes.                                                    |
| **Sessions**     | **Sessions involving me** (default) covers sessions you own, prompted, or were mentioned in. **All sessions** covers every session you can see. Applies to **Agent finished** and questions only. |
| Message detail   | **Private** by default. See [message detail](#message-detail).                                                                                                                                    |

**Automation results** is on by default too, because each automation opts in on its own. See [Automation results](#automation-results).

Without a signed-in profile, these settings apply only to this browser.

**Agent finished** is sent when an agent replies and its child agents are done. The device that shows the conversation does not get it. Automations never send it; turn on **Scheduled task failures** for those.

Selecting a notification opens its approval, question, conversation, or automation run. You always approve or answer in the Control UI.

A helper an agent starts for part of a task (a [sub-agent](/tools/subagents)) does not send **Agent finished**, in browsers, phone and desktop apps, or chat apps. Its answer goes back to the agent that started it, which notifies you when it replies. Later turns the agent drives, such as sending the helper its next step or waking it when its own helpers finish, do not notify either; only a message a person writes into the helper does. A helper still notifies you when it was started as its own chat, when it answers you in its own thread, or when you write to it yourself. Its questions and approval requests still reach you.

A failed automation alerts through **Scheduled task failures** only as its own [failure-alert threshold and cooldown](/automation/cron-jobs/delivery#failure-notifications-on-your-devices) allow: with failure alerts off it sends none, and one set to notify after two failed runs in a row stays quiet on a single failure.

### Automation results

An automation can [notify you when it has a result](/automation/cron-jobs/how-it-works#result-notifications). Turn on **Notify me when it has a result** in the automation's editor, under **Advanced → Results**. After each successful run that produced output, the **Automation results** category sends one notification, titled by the automation's description, else its display name, else its name. A run with nothing to report, such as a check that found nothing, a silent reply, or a result marked as no change, sends none. A failed run sends **Scheduled task failures** instead.

- **Private** says only "An automation has a new result."
- **Names only** names the automation and says it has a new result.
- **Detailed** shows the first line of the result, sanitized and shortened to what a lock screen shows.

Selecting the notification opens the run on the **Automations** page, or the conversation at that run when the automation continues a conversation in place. When the automation also [opens each result as a conversation](/automation/cron-jobs/how-it-works#result-conversations), it opens that new conversation, and opening it clears the notification. A **Scheduled task failures** notification from such an automation opens the conversation its failed run opened. A newer result from the same automation replaces the previous notification. **Automation results** is on by default because each automation opts in on its own; turn it off under **Account defaults**, for one browser or app, for one phone, or for one chat app account. Quiet hours, the agent filter, and session visibility apply as for other categories. It is not about one session, so **Sessions** does not apply to it.

### Message detail

| Level          | What a notification shows                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| **Private**    | Generic text only, such as "Agent finished".                                                                                          |
| **Names only** | The session's title, or the agent's name, with a one-line status. May also name the person, device, task, or automation.              |
| **Detailed**   | The content itself: a one-line gist of the reply, the question, an excerpt of the message that mentions you, or the approval command. |

OpenClaw redacts secrets from detailed text. Summaries come from your [utility model](/gateway/config-agents/models). If it does not answer within 4 seconds, you get the **Names only** text. At **Detailed**, approval commands can appear on your lock screen.

For **Agent finished**, question, and approval alerts, the title at **Names only** and **Detailed** is the session's title when the event has exactly one session you can read: its explicit label, else its generated title, else the agent's display name. Raw session keys and message text never title a notification. **Names only** text is one short line: "Reply ready", "Answer needed", or "Approval needed". **Detailed** text is the content itself: the reply's gist in one line, the question, the mention excerpt, or "Approve: " followed by the command or the plugin approval's title.

On a phone or desktop notification the text is cut to 170 characters, about what a lock screen shows, never splitting an emoji. Chat apps get the whole text.

The agent is named only when it is not the Gateway's default agent. An iPhone app shows it on the subtitle line; browsers, open Control UI windows, and chat apps add it after the session, as "Taxes 2026 · Wren". The name is the one the Control UI shows: its configured identity name, the name in its workspace `IDENTITY.md`, or its roster name, and its id only when none of them names it. **Private** remains generic.

### Receive human mention alerts

Turn on **Someone mentions me** in **Settings → Notifications**. It is **off by default** and needs a signed-in Gateway profile. It works in browsers and chat apps, not in the native macOS, iOS, or Android notifications.

You get an alert when someone picks you from the `@` list in a chat you can access. You do not need to be online. Delivery is best-effort.

The [Mentions tab](/concepts/multi-user#temporary-mentions-inbox) works without this setting.

To test it, ask another signed-in person to pick you from the `@` list and send a message. **Test all browsers** does not test mentions.

### Use more than one Gateway on one phone

We recommend one installed app per Gateway. Open each Gateway at its own HTTPS address or base path, install it, and enable notifications there.

One installed app can also switch between Gateways. Then:

- Every Gateway must use the same VAPID key pair. Do this only for Gateways that you trust equally. Set the keys through each Gateway's secure environment or secret manager, never in URLs or command arguments.
- Each Gateway must set `gateway.publicOrigin` to its browser-reachable HTTPS address.
- Connect the app to each Gateway once.

If the page shows **Unavailable** and **Not subscribed** with a key mismatch, select **Unsubscribe**, then **Enable notifications** and **Test all browsers**. Unsubscribing stops notifications from every Gateway in that app. Afterwards, reconnect to each Gateway once.

## Choose where notifications go

**Settings → Notifications → Where notifications go** holds two account defaults. They follow your signed-in profile to every browser, desktop window and phone app you use. They do not change chat apps: a linked chat account you switched on keeps getting its messages.

**Send to** chooses which of your devices an attention notification reaches:

- **Every device** (default): every device whose own settings allow it, as described above.
- **Only the device I’m using**: while one of your devices is clearly in use, the notification goes to that device only, and your other devices skip it. When none of them is in use, it goes to all of them, as with **Every device**.

A device is in use while its Control UI page or phone app reports that it is in front. This is the same report that keeps a device showing the conversation from being notified. A visible report counts for 25 seconds, and a desktop window counts only while it is focused. An open connection alone does not count. When more than one device is in use, the one you brought to the front most recently wins, and a tie goes to the lower device ID, so browsers, desktop windows and phones all pick the same device. The device in use still follows [What is shown while you are using the app](#what-is-shown-while-you-are-using-the-app): nothing while it shows that conversation, and an in-app banner while it shows something else.

**Clear when viewed** chooses where a notification is removed once you open what it is about:

- **On phones** (default): opening a conversation on any of your devices clears its notifications from your phone apps, and the device you opened it on clears its own.
- **On every device**: its notifications are also withdrawn from your other browsers and desktop windows.

Opening means the conversation was shown in front, the same report as above. A conversation's replies, questions and approvals share its thread, so they are withdrawn together. An alert about no single conversation, such as an account security alert, is not withdrawn this way.

| Where the notification is                | How it is withdrawn                                                                                        |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| A browser or desktop window that is open | The page closes it at once, by its thread and tag                                                          |
| A browser whose page is closed           | The next notification to that browser closes it, or the page does when you next open it or come back to it |
| A phone app                              | A silent clear notice, as with **On phones**, and the app catches up when it next comes to the front       |

The Gateway never sends a browser a push that shows nothing. Chrome and Firefox limit how many of those a site may send, and Apple ends a subscription that receives them, so a withdrawal waits for the browser's next notification or for its page instead. A withdrawal closes only what was shown before it: a newer alert in the same conversation stays.

The Gateway keeps what it delivered to each of your devices and what it withdrew in its state database, so a restart does not forget either. Each record is kept for seven days. A device that stays away longer than that, or misses more withdrawals than the Gateway keeps, keeps those notifications until you dismiss them. Each notification is withdrawn once. Settings are saved to your profile in the `notifications.delivery.v1` preference.

### Catch up on withdrawals in a client

A client asks the Gateway for what was withdrawn from its own device with the `attention.withdrawals.since` method (`operator.read`). The Control UI calls it when its page opens, when the page comes back to the front, and when its service worker receives any push. A phone app calls it whenever it comes to the front, because iOS may drop the silent clear notice.

- Parameters: `{ cursor?: string }`. An omitted or empty cursor reads from the start of what is retained.
- Result: `{ withdrawals: [{ thread, tags, at }], cursor, complete }`, oldest first, for the calling person's calling device only. `thread` is the conversation's thread, `tags` the notification tags withdrawn in it, and `at` the Gateway's time of the withdrawal in milliseconds.
- At most 500 come back at a time. `complete: false` means call again with the returned `cursor`.
- The cursor is opaque. Keep the last one per Gateway origin. A cursor this Gateway never issued reads from the start again, so closing is always safe to repeat.

To apply a withdrawal, remove each delivered notification whose thread is `thread` or whose tag is in `tags`, and whose own `at` (carried on every alert) is not later than the withdrawal's `at`. A notice without `at`, from an older Gateway, counts as earlier.

## Receive notifications in chat apps

You can get the same notifications as direct messages in Slack, Telegram, Discord, Microsoft Teams, Google Chat, or Matrix. You need a signed-in profile with a [linked channel account](/concepts/user-model#channel-identity-links). You do not need browser permission.

Open **Settings → Notifications → Chat apps** and turn on an account. If you are an administrator without linked accounts, OpenClaw may offer to link one. Nothing is linked until you select **Link**.

- Every account is **off** until you turn it on.
- Categories use your **Account defaults** unless you override them for the account. Quiet hours and the agent filter always use the account defaults.
- **Message detail** starts at **Private**, whatever your browser setting is.
- Messages go only to your direct messages, never to groups, channels, or shared threads.
- Some apps need a conversation first. In Telegram, start the bot. In Discord, share a server with the bot. Matrix and Google Chat need an existing direct message.
- OpenClaw does not retry a message that fails.

Without named operator roles (`gateway.roles`), chat apps get only alerts that need no access, such as OpenClaw ID owner alerts.

**When you get no message.** OpenClaw skips a notification when you already see it:

- The conversation is in that same chat account.
- You are viewing the session in the Control UI.
- [Approval forwarding](/tools/exec-approvals) or the channel's own approval messages cover that account.

Approval alerts go to the person who asked and to administrators. OpenClaw does not send another message when an approval is resolved.

### Message layout

A message has a bold title that links to the Control UI, then the text. The link uses your OpenClaw ID address while [remote access](/concepts/experimental-features#openclaw-id-remote-access) is running, or else `gateway.publicOrigin`. Without either, there is no link.

```text
Login fix
Fixed the redirect loop and pushed the branch. Nothing is needed from you.
https://claw.example/chat/research/login-fix
```

## OpenClaw ID owner alerts

When [OpenClaw ID remote access](/concepts/experimental-features#openclaw-id-remote-access) is on, owners get these alerts:

| Alert                                                                                         | Category               | Opens                                        |
| --------------------------------------------------------------------------------------------- | ---------------------- | -------------------------------------------- |
| A member's browser asks to sign in                                                            | **Approval requested** | The browser approval dialog                  |
| A member or node asks to join                                                                 | **Approval requested** | **Access → People**                          |
| A member used a recovery kit to add a browser                                                 | **Account security**   | That member in **Access → People**           |
| Remote access is off because a key file is missing or doesn't match, or newer keys are in use | **Account security**   | **Move to new keys**, on the claw's computer |

- Browser alerts go only to browsers that are OpenClaw ID owner devices. A browser paired directly with the Gateway shows these alerts only in the **Notifications** panel.
- Chat apps need your profile linked to the OpenClaw ID owner account (**Settings → Profile → Identity**).
- The agent filter does not apply to these alerts. Quiet hours do.
- Approve or deny on an owner device in the Control UI.

## Enable notifications in the macOS app

1. Open **Settings → Notifications** in the OpenClaw macOS app.
2. Select **Enable notifications** while the permission shows **Not requested**.
3. Approve the macOS permission prompt.
4. Select **Send test**.

The app also asks after your first chat reply. If the permission shows **Denied**, select **Open System Settings** and allow notifications for OpenClaw there.

### Background session completion

When you start a session in the background from **New Session**, the macOS app notifies you when it finishes. Keep the dashboard open; you can minimize its window. Select the notification to open the session. Other chat replies do not send native notifications.

## Troubleshooting

### Enable is unavailable

Check **Browser support**, the Gateway connection, and **Gateway access**. You need `operator.write`; session-only guest access is not enough. With only `operator.read`, you can see settings but not change them.

### Browser permission is blocked

The page cannot ask again. Allow notifications for the Control UI in the browser's site settings, then reload Settings.

### Permission is granted but the browser is not subscribed

Select **Enable notifications**, then turn on the categories you want.

### Service worker is not ready

Hard-refresh the page. If that does not help, clear site data for the dashboard address and reconnect. Clearing site data also deletes unsent drafts.

### Web Push asks for a Doctor migration

Stop the Gateway, then run `openclaw doctor --fix`.

### An enabled notification does not arrive

Check quiet hours, mute settings, and the agent filter first. Then check the Gateway's `gateway/web-push` logs. They show the endpoint host and the HTTP status or refusal reason. Review these logs before you share them.

HTTP 404 and 410 mean the browser's subscription is dead, and OpenClaw removes it. Enable notifications again in that browser. OpenClaw does not retry a failed notification.

### A phone app gets no alert while it is in the background

A helper an agent started sends no **Agent finished** at all (see [Choose what reaches each device](#choose-what-reaches-each-device)), so its finish logs no `native push decision` line; the alert comes when the agent that started it replies.

A phone app such as an iPhone shell gets an alert through native push unless
someone is looking at it. The app's page reports on its connection whether it is
visible, repeats that every 10 seconds while it stays visible, and reports hidden
when the app goes to the background. The Gateway counts a visible report for 25
seconds, so a phone that was locked without saying so gets its alerts after that.
An open connection alone does not count: iOS keeps a suspended app's connection
open. An older app page that never reports counts as looked at for 25 seconds
after its last message.

Check the Gateway's `gateway/native-push` logs. Each alert logs one
`native push decision` line per registered phone with `decision` (`sent`,
`skipped` or `failed`), the category, the platform, the start of the device
ID, and for a skip or failure the `reason`: `viewing`, `present`, `category-off`,
`quiet-hours`, `agent-filtered`, `not-active-device`, `not-visible`, `out-of-scope`, `scope`,
`relay-off`, `relay-error` or `relay-gone`. Open desktop windows log
`local notification decision` lines under `gateway/local-notifications` the
same way. The lines carry no token, key, notification text or session key.

### What is shown while you are using the app

Each page of the Control UI also says which session it shows and whether that
session's latest message is in view, and every way an alert reaches you follows
the same rules:

| Where you are                           | What you get                                              |
| --------------------------------------- | --------------------------------------------------------- |
| On that session, at its latest message  | Nothing                                                   |
| On that session, scrolled up            | Nothing; the chat shows a New reply pill that jumps to it |
| In the app, on something else           | A banner at the top of the window that opens the item     |
| App in the background, hidden or locked | A system notification                                     |

The banner leaves on its own after a few seconds, or with an upward swipe. A
desktop window counts as in the app only while it is focused. A new alert for a
session replaces the earlier one for that session, approvals and questions stay
on screen until you act on them, and opening a session clears its delivered
notifications. A page from an older version that does not say which session it
shows is treated as before.

A skipped alert logs the reason `viewing` when the device shows the alert's
session, `present` when it is in front on something else and shows the banner,
and, for a phone app's page that is not in front, `away` in the
`local notification decision` line. With **Send to** set to **Only the device
I’m using**, every other device of yours logs `not-active-device` while one is in
use, in the `web push decision`, `local notification decision` and
`native push decision` lines alike.

### A chat app account says Not delivered

For Telegram:

- **Open it in Telegram and press Start**: open the bot and press **Start**. With [several bots](/channels/telegram#multi-agent-account-ownership), do this for each one.
- **You blocked this Telegram bot**: unblock the bot in Telegram.
- **Use the numeric user ID**: the account was linked by username. Link the numeric user ID instead.

For Discord:

- **Allow direct messages from members of a server you share with the bot, or unblock it**: in the server you share with the bot, open **Privacy settings** and turn on **Direct Messages**, or unblock the bot.
- **You don't share a server with it**: join a server the bot is in.
- **Discord has no user with this ID** or **link the numeric Discord user ID**: link your numeric Discord user ID.

See [Set up Discord notifications](/channels/discord/sessions-and-events#receive-openclaw-notifications).

### Tests arrive but approval requests do not

Reload the Control UI once. Your device and your role need `operator.approvals` and `operator.read`, and you must be allowed to see that request.

If one app switches between Gateways, check the [shared key and public address](#use-more-than-one-gateway-on-one-phone).

### A mention is missing or produces no browser alert

- The sender must pick you from the `@` list. Typing your name is not enough.
- Sign in with the profile that was mentioned, and check that you can still open the session.
- Incognito and Goal messages do not support mentions.
- If the mention is in **Notifications → Mentions**, check this browser's subscription, **Someone mentions me**, quiet hours, mute settings, and the agent filter.
- A mention disappears from the list when you dismiss it on another device, when it expires, or when you lose access to the session.

## Related

- [Control UI PWA and Web Push](/web/control-ui/connect-and-pair#pwa-install-and-web-push)
- [iOS push delivery](/platforms/ios)
- [Node notification commands](/nodes)
