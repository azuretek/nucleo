---
summary: "iMessage DM and group policy, mention gating, per-group prompts, ACP bindings, and config writes"
read_when:
  - Deciding who can message the bot
  - Debugging ignored DMs or ignored group messages
  - Binding an iMessage chat to an ACP session
title: "iMessage access control and routing"
sidebarTitle: "Access control"
---

Decide who can message the bot, and how chats map to agent sessions.

## Access control and routing

<Tabs>
  <Tab title="DM policy">
    `channels.imessage.dmPolicy` (default `pairing`) and the DM allowlist `channels.imessage.allowFrom` follow the shared [DM policies](/channels/pairing#dm-policies). `allowlist` requires at least one `allowFrom` entry.

    Allowlist entries must identify senders: handles or static sender access groups (`accessGroup:<name>`). Use `channels.imessage.groupAllowFrom` for chat targets such as `chat_id:*`, `chat_guid:*`, or `chat_identifier:*`; use `channels.imessage.groups` for numeric `chat_id` registry keys.

  </Tab>

  <Tab title="Group policy + mentions">
    `channels.imessage.groupPolicy` (`allowlist` (default), `open`, or `disabled`) and the group sender allowlist `channels.imessage.groupAllowFrom` follow the shared [group policy](/channels/groups#group-policy). `groupAllowFrom` entries can also reference static sender access groups (`accessGroup:<name>`).

    <Warning>
    Under `groupPolicy: "allowlist"`, a group message must pass **two** checks:

    1. **Sender allowlist** (`channels.imessage.groupAllowFrom`): a handle, `accessGroup:<name>`, `chat_guid`, `chat_identifier`, or `chat_id`. If unset, `allowFrom` is used. An empty list, including an explicit `[]`, blocks every group sender.
    2. **Group list** (`channels.imessage.groups`): once it has entries, the chat must match its `chat_id` or `"*"`. If it is empty or missing, only the sender check applies.

    Each failed check logs a warning once:

    - `imessage: groupPolicy="allowlist" for account "<id>" but no group sender allowlist is configured ...`: set `channels.imessage.groupAllowFrom` or `allowFrom`. Adding `groups` alone does not help.
    - `imessage: dropping group message from chat_id=<id> ...`: add that `chat_id` or `"*"` under `channels.imessage.groups`.

    Recommended config:

    ```json5
    {
      channels: {
        imessage: {
          groupPolicy: "allowlist",
          groupAllowFrom: ["+15555550123"],
          groups: { "*": { "requireMention": true } },
        },
      },
    }
    ```

    </Warning>

    Mention gating for groups follows the shared [mention gating](/channels/groups#mention-gating-default) rules. iMessage specifics:

    - iMessage has no native mentions, so only mention patterns count, including those derived from the agent's `identity.name` and `identity.emoji`.
    - With no usable patterns (for example `mentionPatterns: []`), mention gating is not enforced.
    - Control commands from authorized senders do not need a mention.
    - A skipped message logs a warning with the chat ID and the `requireMention: false` fix, once per chat until the channel restarts.

    To process every message from allowed senders in one group, set that chat's `requireMention` to `false`:

    ```json5
    {
      channels: {
        imessage: {
          groupPolicy: "allowlist",
          groupAllowFrom: ["+15555550123", "+15555550124"],
          groups: {
            "*": {},
            "123": { requireMention: false },
          },
        },
      },
    }
    ```

    Replace `123` with the numeric chat ID from `imsg chats --limit 20 --json`. The `"*": {}` entry keeps other groups allowed; leave it out if you want only the listed groups.

    <Warning>
    `channels.imessage.accounts.<account-id>.groups` replaces the whole top-level `groups` map. If you add one, copy every entry you still need, including `"*"`.
    </Warning>

    To allow unmentioned follow-ups only in reply threads started by OpenClaw, set `requireMentionInBotThreads: false` with `requireMention: true` in that group entry. `true` requires a mention there; this needs a usable mention pattern. See [Bot-created threads](/channels/groups#bot-created-threads). OpenClaw recognizes its threads for up to six hours, within the 2,000 most recent sent messages.

    Per-group `systemPrompt`:

    Each `channels.imessage.groups` entry accepts a `systemPrompt` for messages in that group. A group without its own `systemPrompt` uses the one from `groups["*"]`. An empty string (`""`) means no prompt for that group.

    ```json5
    {
      channels: {
        imessage: {
          groupPolicy: "allowlist",
          groupAllowFrom: ["+15555550123"],
          groups: {
            "*": { systemPrompt: "Use British spelling." },
            "8421": {
              requireMention: true,
              systemPrompt: "This is the on-call rotation chat. Keep replies under 3 sentences.",
            },
            "9907": {
              // the wildcard prompt does not apply here
              systemPrompt: "",
            },
          },
        },
      },
    }
    ```

  </Tab>

  <Tab title="Sessions and reply routing">
    <a id="sessions-and-deterministic-replies" />
    - By default (`session.dmScope=main`), DMs share the agent's main session.
    - Each group has its own session (`agent:<agentId>:imessage:group:<chat_id>`).
    - Replies go back to the chat the message came from.
    - Some multi-participant chats arrive marked as direct chats. Add their `chat_id` under `channels.imessage.groups` to treat them as groups.

  </Tab>
</Tabs>

## Inbound services

An iMessage is end-to-end authenticated by Apple. An SMS or RCS message is not: its sender number can be spoofed. `channels.imessage.inboundServices` lists the services a message must have arrived on to be accepted:

```json5
{
  channels: {
    imessage: {
      inboundServices: ["iMessage"],
    },
  },
}
```

- The service is the message's own, read from its row in the Messages database, never the chat's. One direct chat can mix iMessage, SMS and RCS.
- A message whose service is not listed, or that reports no service at all, is dropped before any other rule, with the reason `service not allowed` in the channel log.
- The same list applies to approvals: a tapback or poll vote that would resolve an approval is ignored unless its own service is listed. Approval tapbacks recovered by the background reaction poll carry no service, so with a list set they are ignored and only tapbacks delivered live resolve an approval.
- Unset (the default) accepts every service, as before.
- The service needs an imsg build that reports it on each message (openclaw/imsg#537). With an older imsg every message reports none, so setting the list drops everything; check the channel log for `service=unknown` on dropped messages.

## Owner self-chat

Messages you send to yourself (a note-to-self thread on your own phone number or Apple ID email) can be your own private line to your agent. `channels.imessage.selfChat` routes them to one agent without a binding:

```json5
{
  channels: {
    imessage: {
      selfChat: { agentId: "main" },
      allowFrom: ["+15550100001", "you@example.com"],
    },
  },
}
```

- Only rows Messages marks as sent by you, in a thread whose sender, chat and receiving handle are all the same handle, take this route. Every one of your own handles works, because the receiving handle names the one that got the row.
- The route accepts only the services in `selfChat.inboundServices`, which defaults to `["iMessage"]`. An SMS or RCS row in your self-chat is dropped as `service not allowed`.
- Messages also writes a received copy of every self-chat note. With `selfChat` set, every received row in a self-chat thread is dropped as `self-chat reflection`: it is either that copy or someone spoofing your number. The 10 second duplicate cache is no longer what keeps it out.
- The agent named in `selfChat.agentId` is reserved for this route. Any other iMessage conversation that would route to it, through a binding or as the default agent, is dropped as `owner agent reserved for self-chat`. Give other people their own agents.
- Your own handles must still pass `dmPolicy` and `allowFrom`.
- Messages you send in other people's chats are still dropped as `from me`, unless an owner binding takes them (see [Owner messages in other chats](#owner-messages-in-other-chats)).
- Tapback and poll approvals follow `inboundServices` when it is set and otherwise `selfChat.inboundServices` (default `["iMessage"]`), so a spoofed SMS from your number cannot resolve an approval.
- `selfChat.addressing` decides which notes reach the agent, with the same policy a binding's `addressing` takes (see [Addressing per person](#addressing-per-person)). Unset, or `mode: "always"`, answers every note, as before. With `mode: "triggers"` only a note matching a trigger reaches the agent, and the leading trigger is stripped from the text it gets unless `stripTrigger` is `false`; any other note is dropped as `not addressed`, so the self-chat stays usable for notes to yourself. `mode: "mention"` uses the agent's mention patterns. For example `selfChat: { agentId: "main", addressing: { mode: "triggers", triggers: ["^\\s*robo\\b[\\s,:.-]*"], stripTrigger: true } }`.
- Under `session.dmScope: "per-channel-peer"` the self-chat session is `agent:<agentId>:imessage:direct:<your handle>`, separate from the Control UI's main session.

### Owner messages in other chats

A message you send in someone else's one-to-one chat or in a group can reach an agent through a route binding with `match.from: "owner"` (see [Route the owner's own messages](/concepts/agent-bindings#route-the-owners-own-messages)). Without one, your messages there are dropped as `from me`, as before. The iMessage channel supplies the facts; the binding decides the agent, the trigger and how it answers:

```json5
{
  bindings: [
    {
      // In the chat with Ann, "robo ..." from you goes to Ann's agent.
      agentId: "guest-ann",
      match: { channel: "imessage", peer: { kind: "direct", id: "+15550100002" }, from: "owner" },
      addressing: { mode: "triggers", triggers: ["^\\s*robo\\b[\\s,:.-]*"], stripTrigger: true },
    },
    {
      // Everywhere else, "robo ..." from you goes to your own agent.
      agentId: "main",
      match: { channel: "imessage", from: "owner" },
      addressing: { mode: "triggers", triggers: ["^\\s*robo\\b[\\s,:.-]*"], stripTrigger: true },
      owner: { reply: "chat", confirm: "risky" },
    },
  ],
  messages: { ownerBindings: { enabled: true } },
}
```

- A one-to-one chat matches `peer: { kind: "direct", id: <their handle> }`; a group matches `peer: { kind: "group", id: <chat id> }`. The usual precedence applies: a peer binding beats the channel-wide one, and the first in a tier wins. An owner message no owner binding matches is dropped.
- Your message counts as yours only when Messages marks the row as sent by you, over a service in `inboundServices` (default `["iMessage"]`, which Apple authenticates), with your handle as the receiving handle, and that handle passes `dmPolicy` and `allowFrom`. A spoofed SMS carrying the sent-by-you flag is dropped as `service not allowed`. No group allowlist or mention rule applies.
- Only messages that match the binding's triggers reach the agent; any other message of yours, and an edit (its text starts with `[edited]`, so an anchored trigger never matches it), is decided exactly as before.
- The agent gets your text after the trigger, and a trusted note written by the gateway saying the reply will be visible in a shared chat, who is in it (their handles), which agent it is and that its data is not for this audience, and that relayed text from others is untrusted. Nothing the other participants wrote or set reaches it: no history, quoted message, group name or group prompt.
- Other people's messages in that chat keep their own routes.
- The reply goes to that chat (`owner.reply: "chat"`, the default) or privately to you (`"private"`, your own handle on this account, or `messages.ownerBindings.privateTo`). No read receipt is sent and the session's last route is not moved.
- `owner.confirm` decides whether a reply needs your approval before it is posted in the chat: `never`; `risky` (the default), where a reply the agent marks with `[[confirm]]`, or that a deterministic screen finds touching a configured `owner.sensitive` category (finance, health, legal, credentials, personal; all by default), is held; or `always`. A held reply is sent to you as an approval on your private route; it is posted only when you approve it, and a denial, a timeout (`owner.confirmTimeoutSeconds`, default 300) or no way to ask sends nothing. Approvals need the Gateway's plugin approvals to reach you; until they do, a held reply is never sent.
- The agent's reply arrives back as your own message in that chat. The sent-message cache drops it as `echo`, and a reply that would match a trigger is sent starting with a `»` mark (not a `>` blockquote, which the Markdown formatter strips), so it cannot trigger the agent again.
- `owner.enabled: false` on a binding switches that binding off; `messages.ownerBindings.enabled: false` (or `messages.ownerBindings.channels.imessage.enabled: false`) switches every owner binding off without deleting them.
- In `observeOnly` mode the decision is logged with `"route":"owner command"`, the agent, `reply` and `confirm`, and nothing is sent or asked.

#### Trade-offs

- **Shared visibility.** A reply in the chat is read by everyone in it. Ask in a shared chat only what you would answer in front of that audience, or use `reply: "private"` for that binding.
- **Whose agent answers.** The agent's memory, files and tools come with it. Your own agent knows your private affairs; a guest's agent knows that guest's. Bind a chat to the agent whose data fits the audience: in a chat with one guest, that guest's agent; in a group, an agent without private data, or your own with `confirm: "always"`.
- **Trust.** Your text is trusted because Apple authenticates it; the other participants are never routed through an owner binding, and the agent is told their relayed words are data. The screen is a backstop for the agent's judgment, not a replacement: keep `confirm` at `risky` or `always` wherever your own agent answers.

Recommended: a channel-wide owner binding to your own agent with `reply: "chat"` and `confirm: "risky"`, `confirm: "always"` for groups you share with people outside the household, and peer owner bindings sending each guest's chat to that guest's agent.

## Addressing per person

Guests usually text your own Apple ID, so the agent's account also carries your personal conversations with them. Give each guest binding an `addressing` policy so only messages meant for the agent reach it, for example `addressing: { mode: "triggers", triggers: ["^\\\\s*robo\\\\b"] }`. Unaddressed texts are dropped as `not addressed` before a typing indicator or read receipt. The owner self-chat route has no binding; `selfChat.addressing` gives it the same policy (see [Owner self-chat](#owner-self-chat)). See [Agent bindings](/concepts/agent-bindings#decide-which-messages-reach-the-agent).

## Unbound senders

`channels.imessage.requireBinding: true` makes routing fail closed: an admitted sender whose conversation matches no binding (a configured route binding, an ACP binding or a runtime conversation binding) is dropped and logged as `no binding`. It never falls through to a default agent. Use it with one agent per person: one peer binding per handle, and `dmPolicy: "allowlist"` with `allowFrom` listing the same handles.

```json5
{
  channels: {
    imessage: {
      dmPolicy: "allowlist",
      allowFrom: ["+15550100002", "ann@example.com"],
      requireBinding: true,
    },
  },
  bindings: [
    {
      agentId: "guest-ann",
      match: { channel: "imessage", peer: { kind: "direct", id: "+15550100002" } },
    },
    {
      agentId: "guest-ann",
      match: { channel: "imessage", peer: { kind: "direct", id: "ann@example.com" } },
    },
  ],
}
```

- With `requireBinding` set, the allowlist is checked before any route is resolved, so a sender outside it is dropped as `dmPolicy blocked` without touching routing, also under `agents.ownership: "explicit"`. Without it the route is resolved first, as upstream does.
- The owner self-chat route needs no binding and is not affected.
- Never add a channel-wide iMessage binding (`match: { channel: "imessage" }` alone) when guests text you: it turns every unbound sender into a match for that agent.
- Text from other people is untrusted input to the agent it reaches. Give each person their own agent, workspace and tool policy; an agent's memory is scoped to that agent, so one guest's agent cannot recall another's or the owner's.

## ACP conversation bindings

To bind a chat to an ACP session:

- Run `/acp spawn codex --bind here` inside the DM or allowed group chat.
- Future messages in that same iMessage conversation route to the spawned ACP session.
- `/new` and `/reset` reset the same bound ACP session in place.
- `/acp close` closes the ACP session and removes the binding.

For a permanent binding, add a top-level `bindings[]` entry with `type: "acp"` and `match.channel: "imessage"`.

`match.peer.id` can use:

- normalized DM handle such as `+15555550123` or `user@example.com`
- `chat_id:<id>` (recommended for stable group bindings)
- `chat_guid:<guid>`
- `chat_identifier:<identifier>`

Example:

```json5
{
  agents: {
    entries: {
      codex: {
        runtime: {
          type: "acp",
          acp: { agent: "codex", backend: "acpx", mode: "persistent" },
        },
      },
    },
  },
  bindings: [
    {
      type: "acp",
      agentId: "codex",
      match: {
        channel: "imessage",
        accountId: "default",
        peer: { kind: "group", id: "chat_id:123" },
      },
      acp: { label: "codex-group" },
    },
  ],
}
```

See [ACP Agents](/tools/acp-agents) for shared ACP binding behavior.

## Config writes

iMessage allows channel-initiated config writes by default (for `/config set|unset` when `commands.config: true`).

Disable:

```json5
{
  channels: {
    imessage: {
      configWrites: false,
    },
  },
}
```
