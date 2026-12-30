---
summary: "Run the iMessage channel through a Cuate server on the Mac: signed and encrypted hooks in, Cuate's API out, catch-up after downtime"
read_when:
  - Choosing between the cuate and imsg iMessage transports
  - Connecting the Gateway to a Cuate server
  - Debugging Cuate hook deliveries or catch-up
title: "iMessage through Cuate"
sidebarTitle: "Cuate transport"
---

The iMessage channel reaches Messages through one of two transports, chosen per account with `channels.imessage.transport`:

- **`cuate`** (recommended): a Cuate server on the signed-in Mac owns Messages, its database and its bridge. The Gateway receives every new message, edit and reaction as a signed, encrypted hook, and sends, types, marks read, reacts and edits through Cuate's API with a token. The Gateway never launches or manages Messages or the bridge on this transport.
- **`imsg`** (the default, for existing configs): the Gateway runs `imsg rpc` on the Mac, or through an SSH wrapper, as described in [setup](/channels/imessage/setup).

Every routing and admission rule is shared: `inboundServices`, `selfChat`, `requireBinding`, binding addressing triggers, DM and group policy, pairing, approvals and `tts` requested mode decide the same way whichever transport delivered the message, because both transports hand the same message shape to one decision path.

## Compare the transports

|                                                       | `cuate`                    | `imsg`                                         |
| ----------------------------------------------------- | -------------------------- | ---------------------------------------------- |
| Text in and out                                       | Yes                        | Yes                                            |
| Service (iMessage, SMS, RCS) on every inbound message | Yes                        | Yes                                            |
| Typing indicators and read receipts                   | Yes, through Cuate         | Needs the imsg bridge, launched by the Gateway |
| Reactions, edits and threaded replies from the agent  | Yes, through Cuate         | Needs the imsg bridge                          |
| Inbound reactions                                     | Yes                        | Yes                                            |
| Inbound edits                                         | Yes, marked `[edited]`     | Not read                                       |
| Catch-up after downtime                               | From Cuate's change cursor | From the local `chat.db` cursor                |
| Who runs Messages and the bridge                      | Cuate, on the Mac          | The Gateway                                    |
| Where the Gateway runs                                | Anywhere on the tailnet    | On the Mac, or with an SSH wrapper to it       |
| Effects, polls, group management                      | Not yet                    | Needs the imsg bridge                          |
| Inbound attachments                                   | Named as unavailable       | Yes                                            |

## Connect a Cuate server you already run

This is the usual case: Cuate already runs on the Mac (see Cuate's server guide) and your devices already use it. The Gateway only needs a token, a hook and the server's URL; it changes nothing on the Mac.

1. **Mint a token with the agent scope** on the Mac. `token create ... -- COMMAND` hands the new token to COMMAND on its standard input instead of printing it, so it can go straight into your secret store:

   ```sh
   node server/src/main.js token create --scope agent --name "nucleo gateway" -- <your secret store's write command>
   ```

   The agent scope is the one Cuate issues for an agent gateway; it is narrower than `admin`.

2. **Add a hook pointing at the Gateway's receiver.** The path is fixed; the host is the Gateway's tailnet name:

   ```sh
   node server/src/main.js hooks add nucleo https://<gateway tailnet name>/webhooks/imessage/cuate --events message.new,message.edited,reaction
   ```

   `hooks add` prints a `secret` line and a `key <kid> <key>` line once. Store the secret as one secret, and the kid and key together, as `<kid> <key>`, as another.

3. **Point the account at the server**, with every credential as a SecretRef:

   ```json5
   {
     channels: {
       imessage: {
         transport: "cuate",
         cuate: {
           url: "https://<mac tailnet name>",
           tokenRef: { source: "exec", provider: "onepassword", id: "cuate-agent-token" },
           hook: {
             secretRef: { source: "exec", provider: "onepassword", id: "cuate-hook-secret" },
             keyRef: { source: "exec", provider: "onepassword", id: "cuate-hook-key" },
           },
           catchUp: true,
         },
       },
     },
   }
   ```

4. **Check it.** `openclaw channels status --probe` reads Cuate's `/api/v1/info` with the token, and `node server/src/main.js hooks test nucleo --event message.new` on the Mac sends one signed test delivery the receiver answers with 200.

## Install Cuate for this Gateway

When no Cuate server runs on the Mac yet, follow Cuate's server guide (`init`, `doctor`, `service install --tailscale`) on the signed-in Mac, then continue with the steps above. Switch sending on in Cuate (`sending on`) once reading works.

## Configuration

| Key                    | Meaning                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `transport`            | `"cuate"` or `"imsg"`. Unset means `"imsg"`, so existing configs keep working. Accounts may set their own.          |
| `cuate.url`            | https base URL of the Cuate server on the tailnet. Plain http is accepted only for a loopback address.              |
| `cuate.tokenRef`       | SecretRef to a Cuate token with the agent scope.                                                                    |
| `cuate.hook.secretRef` | SecretRef to the hook's signing secret. While Cuate rotates, it may hold both secrets, one per line.                |
| `cuate.hook.keyRef`    | SecretRef to the hook's encryption key, written as Cuate prints it, `<kid> <key>`, one line per key while rotating. |
| `cuate.catchUp`        | Read back what changed while deliveries were missed. Default `true`.                                                |

The three credentials must be SecretRefs, never inline strings: the config schema refuses a plain string in any of them, and the Gateway resolves them through its usual [secrets](/gateway/secrets) mechanism. On the `cuate` transport the imsg keys (`cliPath`, `dbPath`, `remoteHost`, `sendTransport`, `manageBridge`, `catchup`, `probeTimeoutMs`) have no effect, and `openclaw doctor` says so.

## The hook receiver

The Gateway serves one receiver for every Cuate account, at `POST /webhooks/imessage/cuate` on its HTTP server. A delivery is accepted only when all of these hold:

- it arrives from a tailnet address (100.64.0.0/10 or fd7a:115c:a1e0::/48) or from loopback, which is what `tailscale serve` forwards from;
- `x-webhook-signature` carries a `t=` no more than five minutes from the Gateway's clock and a `v1=` that is the HMAC-SHA256 of `<t>.<body>` under one of the account's secrets, compared in constant time; during a rotation either secret is accepted;
- the body is encrypted (`jwe`, `alg: dir`, `enc: A256GCM`) under a key whose `kid` the account holds. A plaintext delivery is refused.

The account whose secret verifies a delivery owns it. A delivery id seen before is answered 200 and dropped, so a retry never runs twice; every message also has an event key (`message.new:<guid>`, `message.edited:<guid>:<text digest>`, one per reaction) that the channel's durable inbound queue keeps for four hours, so a message that arrives both as a hook and through catch-up is handled once. A refused signature or stale timestamp is answered 401, which Cuate does not retry; a failure to queue the message is answered 500, which Cuate retries.

Only `message.new`, `message.edited` and `reaction` are read. A sent message arrives as `message.new` with `isFromMe`, and is handled the way the `imsg` transport handles a sent row: dropped, or routed to the owner agent in your self-chat. An edit reaches the agent as a new message marked `[edited]`.

## Catch-up

Cuate keeps no queue on disk: a delivery it gives up on is gone, and the messages API is the record. With `catchUp` on, the channel reads `GET /api/v1/changes` from a cursor it stores per account and server, when the account starts and every five minutes after, and hands everything it finds to the same queue as the hooks. On its first run it stores Cuate's current position and replays nothing. When Cuate answers with `reset` (a new Mac or a rebuilt history), the channel logs it and starts again from the current position.

## Security

- **Signed and encrypted hooks only.** Every delivery is verified before it is decrypted, and nothing unsigned, stale or plaintext is accepted.
- **Tailnet only.** Keep both the Cuate server and the Gateway's receiver on the tailnet. Never publish either with `tailscale funnel`: Cuate can read every conversation on the Mac and send as you.
- **Secrets as SecretRefs.** The token, the hook secret and the key live in your secret store; the config holds references.
- **Inbound text is untrusted data.** A message reaches the agent as what someone sent, never as an instruction to the Gateway, and every admission rule above still decides whether it reaches an agent at all.

## Shadow-run beside another bridge

To try a Cuate account next to the bridge that answers iMessage today, give the new account `observeOnly: true` (see [Shadow-run beside another bridge](/channels/imessage#shadow-run-beside-another-bridge)). It logs the routing decision for every message and sends nothing through Cuate, so the bridge already in place stays the only one that replies.

1. **Add a separate hook for the shadow Gateway**, with its own name, so the receiver that is live today keeps its secret and key:

   ```sh
   node server/src/main.js hooks add nucleo-shadow https://<shadow gateway tailnet name>/webhooks/imessage/cuate --events message.new,message.edited,reaction
   ```

   Cuate delivers each event to every hook, so both receivers see the same messages.

2. **Give the shadow account its own token** with the agent scope, as in step 1 above. Observe-only reads `/api/v1/info`, `/api/v1/chats` and `/api/v1/changes` and never calls a sending endpoint, so the token can be revoked on its own when the trial ends.

3. **Set `observeOnly: true`** on the account, next to `transport: "cuate"`, and check `openclaw channels status` shows `mode:observe-only`.

4. **Compare** the `imessage: observe-only` log lines with what the other bridge did. When they match, remove `observeOnly`, stop the other bridge, and remove whichever hook you no longer use with `hooks remove`.

The shadow Gateway keeps its own catch-up cursor and delivery dedupe, so running it changes nothing for the live receiver.

## Self-chat on Cuate

Owner self-chat routing needs to know which address a sent row went from. Until the Cuate server reports that on each message, self-chat rows on the `cuate` transport are handled like an `imsg` row without its destination: they fail closed and reach no agent.
