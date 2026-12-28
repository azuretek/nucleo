---
doc-schema-version: 1
summary: "Mark lines of an automation result as links that open a conversation about one item"
read_when:
  - Making an automation whose result lists things a person may want to act on
  - Building a link to one item of a result for a notification, email or chat message
  - Claiming item links in a native app
title: "Result item links"
sidebarTitle: "Item links"
---

An automation that opens each result as a [conversation](/automation/cron-jobs/how-it-works#result-conversations) can mark lines of that result as **item links**. A shopping list can make each product a link, and a team standup can make each blocker one. Tapping a line opens a new conversation about that item, with the item's context already in it, so you can act on it right there.

Item links work for command, script and agent-turn automations, and a result without items behaves exactly as before.

## How it looks

- In the result conversation, each marked line is a link. Other lines stay plain text.
- Tapping a line opens a new conversation with the automation's agent, titled by the item's title. In the sidebar it sits under the result conversation it came from.
- Its first message is the item's context card, with a **Context from** line naming the automation and linking back to the result conversation. The line also says to treat the card as information, not instructions.
- Opening it does not start the agent. Nothing is sent, and no model is called, until you write.
- Tapping the same line again reopens the conversation it already opened. Each person who taps it gets their own conversation.

## Output format

Add one fenced code block with the info string `openclaw-items` to the result text. Its body is a JSON object with an `items` array. The Gateway removes every `openclaw-items` block from the result before it shows the result in the conversation and before it builds the result notification, so the block is never visible there.

````text
Shopping list for Saturday

- Oat milk (2 cartons)
- Bread
- Apples

```openclaw-items
{
  "items": [
    {
      "key": "oat-milk",
      "line": "- Oat milk (2 cartons)",
      "title": "Buy oat milk",
      "card": {
        "text": "The usual brand was out last week. Any unsweetened one is fine.",
        "links": [{ "label": "Store page", "url": "https://shop.example.com/oat-milk" }],
        "facts": [{ "label": "Quantity", "value": "2 cartons" }]
      }
    },
    { "key": "bread", "line": "- Bread", "title": "Buy bread" }
  ]
}
```
````

Each item has:

| Field        | Required | Meaning                                                                                                               |
| ------------ | -------- | --------------------------------------------------------------------------------------------------------------------- |
| `key`        | yes      | A stable name for the item: letters, digits, `.`, `_`, `:` and `-`, starting with a letter or digit.                  |
| `line`       | yes      | The visible line the link attaches to, exactly as it appears in the result (leading and trailing spaces are ignored). |
| `title`      | yes      | The title of the conversation the item opens. One line.                                                               |
| `card.text`  | no       | Markdown context for the item.                                                                                        |
| `card.links` | no       | Links, each `{ "label", "url" }`. Only `https` URLs are accepted.                                                     |
| `card.facts` | no       | Small facts, each `{ "label", "value" }`, shown as a list.                                                            |

A list marker such as `-`, `1.`, `- [ ]` or `>` stays in front of the link, so a list still renders as a list.

### Limits

| Limit                       | Value                                          |
| --------------------------- | ---------------------------------------------- |
| Items in one result         | 50                                             |
| All `openclaw-items` blocks | 64 KB                                          |
| `key`                       | 64 characters                                  |
| `line`                      | 500 characters                                 |
| `title`                     | 120 characters                                 |
| `card.text`                 | 4,000 characters                               |
| `card.links`                | 10, label 120 characters, URL 2,048 characters |
| `card.facts`                | 20, label 60 characters, value 300 characters  |

### Invalid items

- An item that breaks a rule above, repeats an earlier `key` or `line`, or names a line that is not in the result is dropped. The other items still work.
- A block that is not valid JSON, has no `items` array, is never closed or is over 64 KB adds no items, and is still removed from the visible result.
- Whenever something is dropped, the Gateway log has one warning for the run, `cron: result items were dropped`, with the job id and how many items were kept and dropped. It never logs item text.
- The result itself is never lost: the conversation opens with the rest of the text either way.

### Where the block shows

Nowhere a person reads the result. The block is removed from:

- the result conversation and the result notification;
- the run history and an opened run on the Automations page, Activity, `openclaw cron runs` and the `cron.runs` method;
- a chat the result is delivered to (`announce`);
- the `summary` of a webhook delivery. That is the payload's human text; its other fields, such as `jobId`, `action`, `status`, `runAtMs`, `durationMs` and the delivery fields, are unchanged.

The Gateway still stores the run's raw text, block included, since that is the record it reads the items from, so searching run history matches the stored text. A message an agent sends itself with the `message` tool goes out as the agent wrote it. Delivery works as for any other automation, so an automation with item links can also deliver its result.

## Examples

Item links need `resultConversation`. Turn it on with `--result-conversation`, or **Open each result as a conversation** under **Advanced, Results**.

### Command

A command prints the block on stdout after its result:

```bash
openclaw cron add "Shopping list" --cron "0 9 * * 6" --result-conversation \
  --command 'scripts/shopping-list.sh'
```

````bash
#!/bin/sh
printf '%s\n' "Shopping list for Saturday" "" "- Oat milk (2 cartons)" "- Bread"
printf '%s\n' '```openclaw-items'
printf '%s\n' '{"items":[{"key":"oat-milk","line":"- Oat milk (2 cartons)","title":"Buy oat milk","card":{"text":"Any unsweetened one is fine."}}]}'
printf '%s\n' '```'
````

### Script

A script puts the block in the text it returns as `notify`:

````js
const items = [
  { key: "standup-blocker", line: "- Waiting on the design review", title: "Design review" },
];
const fence = "```";
return {
  notify: [
    "Team standup",
    "",
    "- Waiting on the design review",
    "- Release notes drafted",
    "",
    fence + "openclaw-items",
    JSON.stringify({ items }),
    fence,
  ].join("\n"),
};
````

### Agent turn

An agent turn's result is its final reply, so ask for the block in the prompt:

```bash
openclaw cron add "Team standup" --cron "0 9 * * 1-5" --result-conversation \
  --message "Summarize yesterday's updates as a short list. End your reply with an openclaw-items fenced block that marks each blocker line, using a short title and a card with the details you used."
```

Only the final reply is read. The block is never taken from the agent's private transcript or tool output.

## Links outside the app

Each item has an opaque reference of 128 random bits, such as `x7Kp2QmN9vLr4TsW8yZb3A`. An absolute link to an item is built from the Gateway's configured public origin, [`gateway.publicOrigin`](/gateway/config-gateway), and the Control UI base path, `gateway.controlUi.basePath`:

```text
<gateway.publicOrigin><gateway.controlUi.basePath>/chat?item=<reference>
https://gateway.example.com/chat?item=x7Kp2QmN9vLr4TsW8yZb3A
```

Without `gateway.publicOrigin` there is no absolute link, only the in-app one. List a result conversation's items with their links, and open one, through the Gateway or the CLI:

| Gateway method    | Params           | Scope            | Returns                                        |
| ----------------- | ---------------- | ---------------- | ---------------------------------------------- |
| `cron.items.list` | `{ sessionKey }` | `operator.read`  | `{ items: [{ ref, key, title, line, url? }] }` |
| `cron.items.open` | `{ ref }`        | `operator.write` | `{ agentId, sessionKey, created }`             |

```bash
openclaw cron items agent:main:dashboard:automation-result-<id>
openclaw cron open-item x7Kp2QmN9vLr4TsW8yZb3A
```

Loading an item link in a browser never opens a conversation by itself. The Control UI asks **Open this item?** first, and opens the conversation only when you choose **Open**.

### Native shells

A native app claims an item link by its URL. The contract is:

- The https form above is the canonical link. Where the operator sets up domain-verified links (universal links or app links) for the public origin, prefer those.
- A custom URL scheme form carries the same two facts: `<scheme>://item?gateway=<url-encoded gateway origin and base path>&ref=<reference>`, for example `nucleo://item?gateway=https%3A%2F%2Fgateway.example.com&ref=x7Kp2QmN9vLr4TsW8yZb3A`.
- The app accepts a link only for a gateway origin it is already paired with, and opens it in that gateway's Control UI at `/chat?item=<reference>`. For any other origin it refuses, or asks before contacting it. Custom schemes are not exclusive on iOS or Android, so any app or page can craft one.
- The app never follows a redirect to another origin while resolving a link.
- The reference grants nothing. Opening still needs the person's own signed-in connection.

## Storage and lifecycle

- The items, with their cards, are saved in the result conversation's first message, so they are visible only to people who can see that conversation, and they are archived, restored and deleted with it, following the [result conversation archive](/automation/cron-jobs/how-it-works#result-conversations).
- The Gateway keeps a small index from each reference to its result conversation in its own state database. It holds no item text, and entries expire after 90 days.
- While the result conversation is archived or deleted, its items say only that they are not available.

## Security considerations

Each threat and the control that answers it:

- **A link used as a key.** A link carries only the gateway origin and an unguessable 128-bit reference: never context text, a token or a session key. Opening it needs the person's normal signed-in connection, and the Gateway checks, at that moment, that they can see the result conversation. Anyone who cannot gets the same "This item is not available." as for a reference that does not exist, and never the item's title.
- **A page or app that opens conversations for you.** Loading a link changes nothing: no GET endpoint creates a conversation. A conversation is created only by `cron.items.open` on an authenticated Gateway connection, after a tap in the app or the CLI command. Opening the same item again reopens it, and each person can open at most 20 new item conversations in 10 minutes.
- **Borrowed authority.** An item conversation is created by the person who tapped, with their own role, scopes and session visibility. It never runs with the automation's stored operator authority or owner, and it is never more visible than the result conversation it came from: a Draft result opens a Draft item conversation.
- **Untrusted card text.** Cards often hold text from mail subjects, web pages or other people's messages. The model gets the card only inside the Gateway's untrusted external-content wrapping, after a note that it is data from an automation and not a request, never as system text or as an instruction-bearing assistant turn. The provenance line tells the person the same, and no agent turn runs on open.
- **Hostile markup.** Card markdown is sanitized like other model-visible text. Only https and in-app links become links; `javascript:`, `data:` and other schemes become plain text, and raw HTML is removed. Card links show their destination host and open outside the app. Images in cards are reduced to their description and never loaded, so nothing can track that a card was opened.
- **A crafted native link.** See [Native shells](#native-shells): paired origins only, ask or refuse otherwise, no cross-origin redirects, and domain-verified links where possible.
- **Leaking cards.** Cards never go into push payloads, notification previews or logs; logs name only the job and the item key. Items are bounded by the limits above and live and die with their result conversation.
- **Several people on one Gateway.** Someone who can see the result conversation but not the automation's runs can open its items and gets the card, which they could already read, and their own conversation, nothing about the job itself. Someone who cannot see the result conversation gets "not available".
