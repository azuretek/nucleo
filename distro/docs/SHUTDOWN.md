# Shutdown budget

A Núcleo gateway is built to stop cleanly within **30 seconds** of SIGTERM. That is what lets it run where an instance can be taken away at short notice: spot and preemptible instances, whose provider may give only 30 seconds' warning before reclaiming the machine, and any host that is drained for maintenance on a deadline.

## Where the deadline comes from

Whatever supervises the gateway sends SIGTERM, waits a stop timeout, then kills the process. The gateway sizes its shutdown from that timeout, read in this order:

1. `OPENCLAW_STOP_TIMEOUT_MS`, in milliseconds, when it is set to a whole number of at least 1000. A container runtime enforces a stop timeout but cannot be asked for it from inside the container, so whoever creates the container states it here. The gateway image sets `30000`; `nucleoctl` sets it to the container's own stop timeout.
2. The systemd unit's `TimeoutStopSec`, or launchd's `ExitTimeOut`, when the gateway runs as a service.
3. Otherwise the built-in stop policy of 330 seconds.

A value of `OPENCLAW_STOP_TIMEOUT_MS` that is not usable is ignored with a warning, and the next source is read.

**Keep the runtime's stop timeout and `OPENCLAW_STOP_TIMEOUT_MS` equal.** If the runtime's is shorter, the gateway is killed partway through a drain it planned for longer, and the cleanup it held time for never runs. If it is longer, the gateway simply stops earlier than it had to.

## How the budget is split

From a stop timeout the gateway holds back an exit margin (5 seconds, or a quarter of a short timeout), keeps a cleanup reserve after the drain (up to 10 seconds), and gives the rest to the drain, the time in-flight work has to finish. At 30 seconds that is:

| Stop timeout | Exit margin | Shutdown | Reserve | Drain |
| ------------ | ----------- | -------- | ------- | ----- |
| 30 s         | 5 s         | 25 s     | 10 s    | 15 s  |

The gateway logs its budget at startup and again when it stops:

```
shutdown budget at startup: drain=15000ms shutdown=25000ms reserve=10000ms exitMargin=5000ms; source=OPENCLAW_STOP_TIMEOUT_MS=30000ms
```

A `source=Gateway stop policy=330000ms` line in a container means the gateway could not see its real deadline: set `OPENCLAW_STOP_TIMEOUT_MS`.

## What a stop cuts short

A turn still running when the drain ends does not finish in that process. Its session is kept in the gateway's state, and the turn continues when the gateway starts again. Work that must not be interrupted belongs in something that does not run inside the gateway.

At the stop the gateway marks each running turn for resume within a fraction of a second, then cancels it; on the next start each marked turn continues once ([restart recovery](../../docs/gateway/restart-recovery.md#automatic-resume)). The release workflow proves this on every build before it publishes: `distro/scripts/stop-resume-check.mjs IMAGE` starts the image with a 30 second stop timeout, holds a model reply open, stops the container, and checks that it exits on its own with the turn marked, and that the turn resumes after a restart.
