---
summary: "Install Núcleo on Docker with nucleoctl, then open the Control UI or the Núcleo app."
title: "Install"
---

# Install

Núcleo runs as the `nucleo-gateway` container image. **nucleoctl** installs, checks, updates and rolls it back, with nothing to install but Docker and its own single binary.

## 1. Get nucleoctl

On Linux or macOS:

```
$ curl -fsSL https://nucleo.azuretek.com/install.sh | sh -s -- --channel dev
```

On Windows, in PowerShell:

```
> & ([scriptblock]::Create((irm https://nucleo.azuretek.com/install.ps1))) -Channel dev
```

Or with Homebrew, on macOS or Linux:

```
$ brew install azuretek/nucleo/nucleoctl-dev
```

The scripts pick the binary for your platform from [nucleoctl's releases](https://github.com/azuretek/nucleoctl/releases), check it against the release's `SHA256SUMS` and install it without root: to `~/.local/bin` on Linux and macOS, and to `%LOCALAPPDATA%\nucleoctl\bin` on Windows, which is added to your user PATH. Every release so far is a dev build, so name the dev channel; `--version <tag>` installs one release exactly. Later, `nucleoctl self-update` follows the same channel. With Homebrew, `nucleoctl-dev` follows the dev channel and `nucleoctl` the stable one from the first stable release, and `brew upgrade` updates it.

To do it by hand, download the binary for your platform from the releases and check it against `SHA256SUMS`:

| Platform             | File                                    |
| -------------------- | --------------------------------------- |
| Linux, x86_64        | `nucleoctl-x86_64-unknown-linux-musl`   |
| Linux, arm64         | `nucleoctl-aarch64-unknown-linux-musl`  |
| macOS, Apple silicon | `nucleoctl-aarch64-apple-darwin`        |
| macOS, Intel         | `nucleoctl-x86_64-apple-darwin`         |
| Windows, x86_64      | `nucleoctl-x86_64-pc-windows-msvc.exe`  |
| Windows, arm64       | `nucleoctl-aarch64-pc-windows-msvc.exe` |

```
$ sha256sum -c SHA256SUMS --ignore-missing
$ chmod +x nucleoctl-x86_64-unknown-linux-musl
$ mv nucleoctl-x86_64-unknown-linux-musl ~/.local/bin/nucleoctl
```

The gateway image is Linux only, so on macOS and Windows it runs under Docker Desktop.

## 2. Install the gateway

Every command that changes something prints its plan first and changes nothing until you pass `--apply`:

```
$ nucleoctl install --channel dev
nucleoctl install will:
  1. Pull ghcr.io/azuretek/nucleo-gateway:<release>
  2. Create the volume nucleo-state for the gateway's state
  3. Write the gateway's config into it: local mode, sign-in with a new random token, and the Control UI allowed from http://localhost:18789
  4. Create the container nucleo-gateway: published on 127.0.0.1:18789, restarted unless stopped, NET_RAW and NET_ADMIN dropped, no new privileges, no Docker socket
  5. Start it and wait up to 5 minutes for its health check
  6. Check that the new token signs in, then print the Control UI address
Nothing has changed. Run it again with --apply to install.

$ nucleoctl install --channel dev --apply
Núcleo is running. Open the Control UI at http://localhost:18789/
```

Every release today is a dev build, so name the dev channel; see [Releases](/releases).

`install` refuses when a gateway, or a container or volume by the same name, already exists, so it never writes over a gateway's state. If a step fails it removes what that run created.

## 3. Sign in

```
$ nucleoctl token
```

The token lives only in the gateway's config inside its state volume, never in the container's environment, so `docker inspect` does not show it. Use it to sign in to the Control UI, or in [the Núcleo app](/clients), which keeps it for you.

## Reach it from elsewhere

By default the gateway listens on this machine only. To reach it from other devices, put it behind something that adds TLS rather than opening the port: `tailscale serve 18789` on a tailnet, or a reverse proxy such as Caddy with a certificate. Add the address you will use to the gateway's `gateway.controlUi.allowedOrigins`.

Options: `--listen ADDRESS` (default `127.0.0.1`), `--port PORT` (default `18789`), `--name NAME` (default `nucleo-gateway`), `--volume NAME` (default `nucleo-state`), `--stop-timeout SECONDS` (default 30).

## Next

- [Update and roll back](/update)
- [Run it day to day](/manage)
- Set up channels, models and agents: these work as in OpenClaw, so follow the [OpenClaw documentation](https://docs.openclaw.ai/start/getting-started).
