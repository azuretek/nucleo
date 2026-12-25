---
summary: "Move a Núcleo gateway to a new release with nucleoctl, and roll back by itself when the new one is not healthy."
title: "Update and roll back"
---

# Update and roll back

```
$ nucleoctl update
nucleoctl update will:
  1. Pull ghcr.io/azuretek/nucleo-gateway:<new release>
  2. Stop nucleo-gateway; the gateway is down from here until the new one is healthy
  3. Copy the state volume nucleo-state into nucleo-state-previous while it is stopped
  4. Keep the old container as nucleo-gateway-previous, stopped, for rollback
  5. Create nucleo-gateway from the new image with every setting of the old container
  6. Start it, wait up to 15 minutes for its health check, then check its version and that it answers
  7. If it fails, roll back by itself: the old container and the state as it was before the update
Nothing has changed. Run it again with --apply to update.
```

## It rolls back by itself

If the new version's health check fails, the container stops, or `--health-deadline` passes (900 seconds by default), `update` returns to the old container and the state as it was, and exits `1`. Pass `--no-rollback` to leave a failed update in place for inspection.

One generation is kept for rollback: the old container, stopped, and a copy of the state taken while the gateway was stopped. `nucleoctl rollback --apply` returns to them by hand, so anything changed since the update is lost. It also finishes an update that was interrupted partway.

Before it changes anything, `update` refuses if the gateway holds a lock file written before it started, because a new gateway could refuse to start on it.

## Check a model answers

A gateway can pass its health check and still fail every turn, for example when a release breaks a provider's sign-in. `--probe-model` asks the gateway for one model answer once the update has succeeded and reports which model answered and how long it took:

```
$ nucleoctl update --apply --probe-model
Model probe: the default model answered in 2.3 seconds
```

A failed probe is a warning, not a rollback, because a provider can fail for reasons a release does not cause.

## Run it detached

An update restarts the gateway, so an assistant running in that gateway that starts one would be stopped by it. `--detach` starts the work in a process of its own that outlives the caller:

```
$ nucleoctl update --apply --detach
Started detached run 20261217T231530Z-1a2b.
nucleoctl status --run 20261217T231530Z-1a2b shows how it is going.
```

Each run keeps a log and a state file that reads `running`, then `done` or `failed: <reason>`.

## Channels and versions

`--channel stable` follows full releases and `--channel dev` the newest builds. `update` without `--channel` follows the gateway's own. `--version` or `--image` picks one release exactly, and `--allow-downgrade` permits an older one. See [Releases](/releases).

## The stop timeout

A Núcleo gateway is built to stop cleanly within its stop timeout, 30 seconds by default, which is what lets it run on spot and preemptible instances. nucleoctl tells the gateway its timeout, and the gateway sizes its drain and cleanup to fit. See [Configuration](/configuration#shutdown-budget).

## A gateway with its own tools

An install that adds tools to the gateway keeps a Dockerfile whose `FROM` names a Núcleo release. `--build DIR` builds it on the gateway's channel and moves to it:

```
$ nucleoctl update --build ./gateway --apply
```

## A gateway nucleoctl did not make

`--adopt` lets `update` take over a gateway something else runs, such as Docker Compose, keeping every setting of the old container. Stop managing it with the tool that made it, or the two will undo each other.
