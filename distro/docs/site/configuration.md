---
summary: "What a Núcleo gateway does differently from OpenClaw out of the box: shutdown, the container, updates, versions and links."
title: "Configuration"
---

# Configuration

A Núcleo gateway is configured as an OpenClaw gateway is, with the same settings and the same file; see [OpenClaw's configuration reference](https://docs.openclaw.ai/gateway/configuration). This page covers what differs.

## Shutdown budget

A Núcleo gateway is built to stop cleanly within **30 seconds** of SIGTERM, so it can run on spot and preemptible instances and on hosts drained on a deadline. It reads its stop timeout in this order:

1. `OPENCLAW_STOP_TIMEOUT_MS`, in milliseconds. The image sets `30000`, and nucleoctl sets it to the container's own stop timeout.
2. The systemd unit's `TimeoutStopSec`, or launchd's `ExitTimeOut`.
3. Otherwise a built-in 330 seconds.

From the timeout it keeps an exit margin and a cleanup reserve, and gives the rest to finishing in-flight work:

| Stop timeout | Exit margin | Reserve | Drain |
| ------------ | ----------- | ------- | ----- |
| 30 s         | 5 s         | 10 s    | 15 s  |

It logs the budget at startup and when it stops:

```
shutdown budget at startup: drain=15000ms shutdown=25000ms reserve=10000ms exitMargin=5000ms; source=OPENCLAW_STOP_TIMEOUT_MS=30000ms
```

Keep the runtime's stop timeout and `OPENCLAW_STOP_TIMEOUT_MS` equal.

## The gateway container

A gateway nucleoctl installs runs with `NET_RAW` and `NET_ADMIN` dropped, no new privileges and no Docker socket, published on `127.0.0.1` only. Its sign-in token lives in its config, never in its environment. See [Install](/install).

## Updates and versions

- The gateway checks **Núcleo's** releases for updates, not OpenClaw's, and compares them against its Núcleo version.
- Its hello reports its Núcleo version beside the OpenClaw version it runs, so the Control UI and the Núcleo app show Núcleo's first, with our commit, and OpenClaw's release on a secondary line.

## Links

Docs links in the Control UI, the CLI and the gateway go to this site for what is Núcleo's own and to OpenClaw's documentation for everything else. Support goes to [Núcleo's issue forms](https://github.com/azuretek/nucleo/issues/new/choose), and pull request attribution names Núcleo.

## The Núcleo app

When the Control UI runs inside the Núcleo app, the Núcleo app publishes its own name and version to the page, and the version surfaces name the Núcleo app first. See [the Núcleo app](/clients).
