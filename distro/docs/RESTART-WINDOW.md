# Restart window: keeping the gateway reachable while it restarts

One gateway process serves every client of an install. While it stops, restarts or recovers from a crash, nothing is listening, so every client loses its connection and every new message has nowhere to go. For one person that is an inconvenience. For an install many people use (#214) every restart, upgrade and crash is an outage for all of them. This document picks how Núcleo closes that window, from measurements of how long it is today, and names the work that implements it (#418).

## What happens today

A stop or restart closes the gateway's listener, drains, records each running turn for [restart recovery](../../docs/gateway/restart-recovery.md), and exits within the [30 second budget](SHUTDOWN.md). The next process takes [state ownership](../../docs/gateway/gateway-lock.md), binds the port again, and resumes each recorded turn once. Recovery already makes the turn itself safe: it continues in the next process instead of being lost. What it does not cover is the time in between, when a client that connects is refused.

### How long nothing serves

Measured with [proof/restart-window/](proof/restart-window/) on the published `nucleo-gateway:0.0.1-dev.199` image, on an otherwise idle Linux host with an empty state directory, three runs of each kind. "Port refused for" is how long the listener refused connections; "back until `/readyz` is 200" runs from the moment the restart was triggered until `/readyz` returned 200 again.

| Restart                                       | Port refused for | Back until `/readyz` is 200 |
| --------------------------------------------- | ---------------- | --------------------------- |
| Container stop and start (`docker stop`)      | 8.0 to 9.3 s     | 10.7 to 17.1 s              |
| The gateway's own restart (SIGUSR2)           | 4.0 s            | 5.2 s                       |
| Crash (`SIGKILL`, then the runtime starts it) | 7.5 to 19.3 s    | 9.8 to 23.6 s               |

The first start of the image took 11.9 s to ready. A container stop itself took 0.6 to 1.8 s, so nearly all of a stop and start is startup. The gateway's own restart closes the listener too, for about 4 s: the port is dark on every kind of restart, not only when the container is replaced. One of the three SIGUSR2 runs showed no window at all (`/readyz` failed for one sample and the listener never closed); whether that signal restarted the gateway was not established, so it is left out of the table. The raw output is in [proof/restart-window/](proof/restart-window/README.md).

An empty state directory is the best case. A production-sized store starts much more slowly: #158 measured more than 10 minutes with the port closed while Doctor ran, #167 about 90 seconds of steady-state restart, and #178 a port that accepts but completes no handshake for 25 to 29 s after the bind.

## What a client must see

- **Never a lost session.** Sessions live in the gateway's state, not in the process, so they already survive a restart. A client that reconnects gets the same session back by following the gateway's [reconnect contract](../../docs/gateway/clients.md#recover-state-after-reconnect): resubscribe, reload history, adopt any in-flight run.
- **Never a duplicated turn.** A `chat.send` retried with the same `idempotencyKey` is compared against the persisted transcript, not only the in-memory dedupe cache, so a retry after a restart is answered as a replay instead of starting a second turn (`respondChatSendRetry` in `src/gateway/server-methods/chat-send-pre-admission.ts`). The only requirement on a client is the one the protocol already makes: retry with the key it first sent.
- **A connection that waits instead of one that is refused.** Today a client connecting during the window gets `ECONNREFUSED` and retries on a backoff (the Control UI's reaches 5 s, `ui/src/lib/gateway-availability.ts`), so it reconnects up to a backoff step after the gateway is ready, and a webhook or HTTP caller that does not retry loses its request. With the design below a connection made during the window is accepted by the kernel and answered as soon as the next process is ready, so the client shows "reconnecting" for exactly the window.

## Options weighed

### 1. A restart supervisor inside the image (chosen)

A small, long-lived process becomes the image's command, under `tini`. It creates the listening socket once, before the first gateway starts, and keeps it for the life of the container. It runs the gateway as its child and hands that child the socket, and when the child exits for a restart it starts the next one with the same socket.

The supervisor holds the socket, never the traffic. It does not proxy: the gateway accepts and serves every connection itself, as it does today. A proxy in front would make every client appear to come from loopback, which the gateway treats as local trust (loopback pairing approval, `gateway.trustedProxies`), so it would turn a reachability feature into an authentication change. Handing over the socket keeps every peer address, TLS and auth exactly where they are.

During the window the socket stays open and listening, so a client's connection completes in the kernel and waits in the accept backlog until the next gateway accepts it. That holds new connections; connections the old process had open still close when it exits, because their WebSocket state lives in that process. The gateway already closes them at shutdown with WebSocket code 1012, "service restart" (`src/gateway/server/connection.ts`), which clients treat as retriable, and the reconnect then waits in the backlog instead of being refused.

What it builds on, rather than adding:

- **The external supervisor contract upstream already has** (`OPENCLAW_SUPERVISOR_MODE=external`, [restart and supervision](../../docs/cli/gateway/restart-and-supervision.md#external-supervisors)). A restart the gateway asks for writes a bounded restart handoff and exits cleanly; the supervisor consumes it with `openclaw gateway restart-handoff consume --expected-pid`, starts the next process, and reports success only once that process owns its listener and `/startupz` says `started`. A refused or missing handoff means the supervisor exits non-zero, as the contract requires, so the container's restart policy acts.
- **Restart recovery for the turn in flight.** The supervisor does nothing to turns. The exiting process records them and the next one resumes them, exactly as on a container restart today. `OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE` keeps one token for the life of the container, so every process inside it resumes the previous one's work.
- **State ownership as the single-instance guard.** Today the exclusive bind is the third layer of the [gateway lock](../../docs/gateway/gateway-lock.md#three-layers). With an inherited socket the bind can no longer refuse a second gateway, and it does not need to: the process owner sidecar already refuses a second owner of the state before either binds.
- **A crash** restarts the child inside the same container and namespace, so state ownership is reclaimed at once instead of after the 90 second heartbeat expiry a replacement container waits for. The supervisor applies the same bound as the gateway's restart-loop breaker (three unclean exits in five minutes) and then exits non-zero, so a crash loop still reaches the container runtime, and #417's rollback, instead of being retried forever inside the container.

It needs one change to the gateway: listen on an inherited socket when one is passed instead of binding the configured port (`listenGatewayHttpServer` in `src/gateway/server/http-listen.ts`, where Node's `server.listen({ fd })` already supports it). Everything else is new code in the image.

What it does not do: survive a host failure, or keep a connection that was open across the restart.

### 2. A warm standby

A second gateway on the same state, taking over when the primary's lease lapses, would survive a host failure. It does not fit the state as it is:

- One process owns a state directory by design. `OPENCLAW_ALLOW_MULTI_GATEWAY=1` does not permit sharing mutable state, and the process owner refuses a second live owner.
- The state is local SQLite. Two hosts sharing it means a network filesystem under SQLite, which SQLite's own locking does not make safe.
- A takeover across PID namespaces already exists, and it waits out the owner's 90 second heartbeat before the standby may even start its own startup. A standby is therefore slower to recover from a process crash than a supervisor restarting the child in place, which is the common failure.

A standby becomes worth building only once state lives somewhere two hosts can share safely, which is a decision for #214's state design rather than for this one. It is not filed as work here.

### Alternatives already rejected in #418

- **Faster startup alone** shortens the window without removing it and does nothing for a crash. It stays worth doing (#178), and it shortens how long a held connection waits.
- **A load balancer in front of two independent gateways** lands a reconnect on a gateway that has never seen the session.

## How it composes

- **The 30 second stop budget.** On SIGTERM the supervisor forwards it to the gateway and waits for it to exit within the same budget, then exits itself. It holds no work of its own, so it adds nothing to the drain. `OPENCLAW_STOP_TIMEOUT_MS` still describes the container's deadline, and the gateway still sizes its shutdown from it.
- **Automatic rollback (#417).** An image upgrade replaces the container, and with it the supervisor and its socket, so the supervisor does not shorten an upgrade's window; it shortens restarts and crashes inside one image. Rollback stays a decision about which image runs. What the supervisor gives #417 is a clean signal: a crash loop exits the container instead of being retried forever inside it.
- **Deployment (#214).** Nothing beyond the image and its config: the supervisor ships in the image, starts as its command, and needs no sidecar, orchestrator or second host.

## Work this files

- **The supervisor in the image** (#451): the long-lived process, socket ownership, restart handoff consumption, crash restart bounded by the restart-loop breaker, stop budget forwarding, and a check in the release workflow beside `stop-resume-check.mjs` that a restart and a crash leave no refused connection.
- **The gateway listens on an inherited socket** (#450): a patch to `listenGatewayHttpServer` that takes a passed listening socket instead of binding, keeps it open across an in-process restart, and leaves the single-instance guard to state ownership, with tests that fail without it. It goes upstream as well, since any external supervisor can use it.

Clients need no change: they already retry a 1012 close and recover the session by the reconnect contract.
