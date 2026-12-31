---
summary: "Route channel accounts and conversations to the right OpenClaw agent"
title: "Agent bindings"
doc-schema-version: 1
read_when:
  - Routing channel accounts to different agents
  - Sending one conversation to a specialized agent
  - Deciding whether one agent is sufficient
---

An agent binding decides which agent answers a message. Each binding names an `agentId` and matches the channel, account, peer, guild, team, or Discord role that the message came from.

Bindings only pick the agent. They do not create channel accounts or grant access. Pairing, `dmPolicy`, group policy, and allowlists decide who can send messages; configure those separately.

## When to use a binding

With one agent you do not need bindings. Use them to split traffic, for example:

- one channel account per agent
- a support inbox routed to a support workspace
- one direct message or group routed to a specialist
- a guild, team, or Discord role routed differently from the rest of an account

Configure the channel account first, then bind it. A binding pointing at an account the channel never accepts does nothing.

## Route an account to an agent

This example sends the Discord account named `support` to its own agent and workspace, and all other Discord accounts to `main`:

```json5
{
  agents: {
    ownership: "explicit",
    entries: {
      main: {
        workspace: "~/.openclaw/workspace",
      },
      support: {
        workspace: "~/.openclaw/workspace-support",
      },
    },
  },
  bindings: [
    {
      agentId: "support",
      comment: "Route the support bot account to the support agent",
      match: {
        channel: "discord",
        accountId: "support",
      },
    },
    {
      agentId: "main",
      match: {
        channel: "discord",
        accountId: "*",
      },
    },
  ],
}
```

Add bindings for your other channels too. If no binding matches and OpenClaw has no default agent to use, routing fails with `AGENT_SELECTION_REQUIRED`. Add a binding to fix it.

An older config may have `default: true` on one agent. It cannot be combined with `agents.ownership: "explicit"`. Run [`openclaw doctor --fix`](/gateway/doctor/config-migrations) to convert it to explicit bindings.

Binding changes apply without a restart, unless `gateway.reload.mode` is `off`. Check the result:

```bash
openclaw agents list --bindings
openclaw channels status --probe
```

## Match a specific conversation

Add `match.peer` when only one direct message, group, or channel should reach the specialized agent:

```json5
{
  bindings: [
    {
      agentId: "support",
      match: {
        channel: "discord",
        accountId: "default",
        peer: {
          kind: "channel",
          id: "123456789012345678",
        },
      },
    },
  ],
}
```

`peer.kind` accepts `direct`, `group`, or `channel`. Use the channel's stable peer ID, not a display name.

## Decide which messages reach the agent

A binding can say which of the matched messages the agent should answer, with `addressing`. It works the same on every channel that supports it (iMessage first):

```json5
{
  bindings: [
    {
      agentId: "guest-ann",
      match: { channel: "imessage", peer: { kind: "direct", id: "+15550100002" } },
      addressing: { mode: "triggers", triggers: ["^\\s*robo\\b"] },
    },
  ],
}
```

- `mode: "always"` (the default, and what a binding without `addressing` does): every matched message reaches the agent.
- `mode: "triggers"`: only messages that match one of `triggers` (case-insensitive regular expressions) reach the agent. Without `triggers`, the agent's own mention patterns are used. A trigger at the start of the message is removed before the agent sees it; set `stripTrigger: false` to keep it. A message that is only the trigger is passed whole.
- `mode: "mention"`: only messages that mention the agent, natively or through its mention patterns, reach it.

A message that does not address the agent is dropped as `not addressed` before any typing indicator or read receipt, so a personal conversation in the same chat stays untouched. Use `triggers` when people who text you also text the agent's account for their own reasons.

Accepted edge case: if a reply the agent sends starts with its own trigger and its echo is not recognized, it could address the agent again. Sent rows are dropped as the account's own messages outside self-chat, and self-chat echoes are matched against what was sent, so this needs both checks to miss.

## Route the owner's own messages

Messages the account owner sends in other people's chats are normally not routed at all. A binding with `match.from: "owner"` takes exactly those messages, in the conversations it matches, and nothing else:

```json5
{
  bindings: [
    {
      agentId: "guest-ann",
      match: {
        channel: "imessage",
        peer: { kind: "direct", id: "+15550100002" },
        from: "owner",
      },
      addressing: { mode: "triggers", triggers: ["^\\s*robo\\b[\\s,:.-]*"] },
    },
    {
      agentId: "main",
      match: { channel: "imessage", from: "owner" },
      addressing: { mode: "triggers", triggers: ["^\\s*robo\\b[\\s,:.-]*"] },
    },
  ],
}
```

- Owner bindings use the ordinary match fields and precedence: a peer match wins over an account or channel-wide one, and within a tier the first in config order wins. A channel-wide owner binding, as in the second entry, is the default for every chat no narrower owner binding matches.
- An owner message no owner binding matches is dropped, never sent to a default agent. With no owner bindings at all, the owner's messages are dropped exactly as before.
- Owner bindings and ordinary bindings never see each other's messages: the first binding above takes the owner's `robo` messages in that chat, and the other person's messages there keep their own binding.
- `match.from` requires `addressing` with `mode: "triggers"` and a `triggers` list, because without one every message the owner sends in the matched chats would reach the agent. A message that does not match a trigger is dropped as before.
- The reply goes to the conversation the message came from, so everyone in it sees the answer.
- The channel decides what counts as the owner. Only channels that report it take part; today that is iMessage, which requires the row to be marked as sent by you over an Apple-authenticated service (see [iMessage access control](/channels/imessage/access-control#owner-messages-in-other-chats)).

`from` names whose message a binding takes, beside `peer`, which names where. `"owner"` is the only value, and leaving it unset keeps a binding to everyone else's messages, as before.

## Match fields and precedence

<a id="common-mistakes" />
<a id="omitting-accountid-to-mean-every-account" />
<a id="binding-to-an-unknown-agent" />
<a id="treating-bindings-as-access-control" />

| Field                | Meaning                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `agentId`            | Required. An agent in `agents.entries`. An unknown agent fails with `AGENT_SELECTION_REQUIRED`.                    |
| `match.channel`      | Required. The channel.                                                                                             |
| `match.accountId`    | One channel account. If you leave it out, only the channel's default account matches. Use `"*"` for every account. |
| `match.peer`         | One direct message, group, or channel, or a wildcard                                                               |
| `match.guildId`      | A Discord guild                                                                                                    |
| `match.teamId`       | A team, on channels that have them                                                                                 |
| `match.roles`        | Discord role IDs, checked together with the guild                                                                  |
| `session.dmScope`    | Overrides the session scope for matched direct messages                                                            |
| `session.groupScope` | `main` or `per-group`, for matched groups and channels                                                             |
| `match.from`         | `"owner"` takes only the account owner's own messages. See [owner's messages](#route-the-owners-own-messages).     |
| `addressing`         | Which messages reach it: `always`, `triggers`, or `mention` ([more](#decide-which-messages-reach-the-agent))       |

The most specific match wins: a conversation beats a guild or team, which beats an account, which beats a whole channel. If two bindings are equally specific, the first one in the config wins.

Entries with `type: "acp"` are for persistent ACP conversations and need an exact `match.peer.id`. See [ACP agents](/tools/acp-agents).

## Related

- [Multi-agent routing](/concepts/multi-agent)
- [Agent configuration](/gateway/config-agents)
- [Channel routing](/channels/channel-routing)
