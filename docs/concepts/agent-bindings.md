---
summary: "Route channel accounts and conversations to the right OpenClaw agent"
title: "Agent bindings"
doc-schema-version: 1
read_when:
  - Routing channel accounts to different agents
  - Sending one conversation to a specialized agent
  - Deciding whether one agent is sufficient
---

When a message arrives on a channel, OpenClaw has to decide which agent answers it. An agent binding makes that choice for a slice of your traffic — each binding names an `agentId` and matches channel facts such as the account, peer, guild, team, or Discord roles, and the matched agent owns the resulting session.

Bindings only pick the agent. They do not create channel accounts and they do not grant access — a binding is consulted only after the channel has already accepted the message through its normal pairing, allowlist, and account rules.

## When to use a binding

With one configured agent, every conversation can share one workspace, one model policy, and one session boundary without bindings. Reach for bindings when you want a stable split, for example:

- one channel account per agent
- a support inbox routed to a support workspace
- one direct message or group routed to a specialist
- a guild, team, or Discord role routed differently from the rest of an account

Configure the channel account first, then bind it. A binding pointing at an account the channel never accepts does nothing.

## Route an account to an agent

This example uses explicit multi-agent ownership, routes the Discord account named `support` to its own agent and workspace, and sends other Discord accounts to `main`:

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

Messages on the `support` account now resolve to `agentId: "support"`. The channel-wide binding routes other Discord accounts to `main`; add bindings for other channels that need routing.

When no binding matches, routing can use a caller-supplied owner, a configured or preserved default owner, or the sole configured agent. If none is available in a multi-agent setup, routing reports `AGENT_SELECTION_REQUIRED` and asks you to add a binding.

Older configurations may still contain one `default: true` marker. [Doctor migration](/gateway/doctor/config-migrations) carries that ownership into explicit bindings and service targets while preserving existing explicit choices. The marker cannot be combined with `agents.ownership: "explicit"`.

Valid binding changes apply automatically under the default `hybrid` [reload mode](/gateway/configuration/hot-reload). If `gateway.reload.mode` is `off`, restart the Gateway to apply them. Then verify the roster and channel accounts:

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

Every binding requires `agentId` and `match.channel`. Additional fields control matching and session scope:

- `accountId`: one configured account. Omitting it matches only the channel's default account; `"*"` is an explicit channel-wide fallback.
- `peer`: a concrete or wildcard direct, group, or channel peer
- `guildId` and `teamId`: channel-specific group-space constraints
- `roles`: Discord role IDs, evaluated together with the guild constraint
- `session.dmScope`: an optional session-scoping override for matched direct messages
- `session.groupScope`: an optional `main` or `per-group` override for matched groups and channels
- `addressing`: which matched messages reach the agent (`always`, `triggers` or `mention`); see above
- `from`: `"owner"` to take only the account owner's own messages; see [Route the owner's own messages](#route-the-owners-own-messages)

Precedence is by specificity: concrete conversation and group-space matches win over account and channel fallbacks. Within the same tier, the first binding in config order wins — put narrow rules before broad ones when they share a tier.

Top-level `bindings` also accepts `type: "acp"` entries for persistent ACP conversations. Those require a concrete `match.peer.id` and follow the ACP conversation identity contract instead of ordinary route precedence; see [ACP agents](/tools/acp-agents) when that is what you need.

## Common mistakes

### Omitting accountId to mean every account

An omitted `accountId` matches only the channel's default account. If you want a channel-wide fallback, say so explicitly with `accountId: "*"`.

### Binding to an unknown agent

Choose an `agentId` from `agents.entries`. Do not rely on a missing target falling back to another agent. If routing reports `AGENT_SELECTION_REQUIRED` for a binding, update its `agentId` to the intended configured agent.

### Treating bindings as access control

Bindings choose an agent for messages that were already admitted. Pairing, `dmPolicy`, group policy, and allowlists are separate controls — configure them independently.

## Related

- [Multi-agent routing](/concepts/multi-agent)
- [Agent configuration](/gateway/config-agents)
- [Channel routing](/channels/channel-routing)
