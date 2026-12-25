---
summary: "Check on a Núcleo gateway, change its environment and secrets, and write the setup down with nucleoctl."
title: "Run it day to day"
---

# Run it day to day

## Status

```
$ nucleoctl status
Container  nucleo-gateway
State      running, healthy
Image      ghcr.io/azuretek/nucleo-gateway:<release>
Version    <release> (pin <OpenClaw release>)
Volume     nucleo-state -> /state
```

`--json` gives the same for scripts. Exit codes: `0` success, `1` an error, `2` a usage error, `3` the gateway was found but is not running and healthy. `nucleoctl status --run ID` shows one detached run.

## Environment and secrets

`nucleoctl env list` names the gateway's environment variables and never shows a value. `env set NAME --apply` reads a value from standard input, and `env unset` removes one; each recreates the gateway the way `update` does, with the same rollback.

A value in the container's environment can be read by anyone who can run `docker inspect`. For credentials, use the gateway's own secret store: a value there is write-only, and the gateway uses it without a restart.

```
$ op read 'op://Vault/OpenAI/credential' | nucleoctl secret set OPENAI_API_KEY --apply
$ nucleoctl secret list
```

Values reach the store on standard input, never in a command line, and nucleoctl never prints one.

## Write the setup down

`nucleoctl spec` prints the gateway and every long-running container in its network as a Docker Compose file, or with `--format kubernetes` as Kubernetes manifests. No environment value is printed.

```
$ nucleoctl spec > compose.yaml
```

## Back up

`nucleoctl backup` and `restore` write and restore a consistent copy of the gateway's state.

## Everything else

Channels, models, agents, tools and the rest of the gateway work as in OpenClaw. See the [OpenClaw documentation](https://docs.openclaw.ai).
