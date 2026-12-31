# A lock record left by the old pin refuses the roll, and recover-lock clears it

**Claim.** When the 2026.9.8 gateway stops without releasing its lock, the 2026.12.12 gateway's first start on that state is refused, because the record carries no PID namespace evidence. The documented step in [UPGRADE.md](../../UPGRADE.md) step 5 clears it, and the start then succeeds. A rehearsal copy that leaves `.openclaw/tmp/` out never meets the record, so `restart-measure.sh` now refuses such a copy.

**How.** [`reproduce.sh`](reproduce.sh) runs every step on a throwaway home with no network and placeholder secrets:

```sh
distro/docs/proof/legacy-lock-roll/reproduce.sh \
  ghcr.io/azuretek/nucleo-gateway:0.0.1-dev.103 \
  ghcr.io/azuretek/nucleo-gateway:0.0.1-dev.193 <work>
```

`0.0.1-dev.103` carries `nucleo.pin` v2026.9.8 and `0.0.1-dev.193` carries v2026.12.12 (read from each image's labels). The old pin starts on a fresh home and is killed with SIGKILL once it logs ready, which leaves its records behind the way an unreleased holder does.

**Result, 2026-12-31 (UTC), `state` ended `done`:**

```text
== 00:54:57 1. old pin starts, then is killed
2026-12-31T00:55:27.738+00:00 [gateway] ready
lock records left behind:
tmp/agent-cli/openclaw
tmp/openclaw-1000/gateway.state.lock
tmp/openclaw-1000/state.b569bc86acc3899d.lock

== 00:55:30 2. a copy without tmp/ is refused
refuse: <work>/home-no-tmp/.openclaw has no tmp/; copy production's, which holds its lock records (create it empty if production has none)

== 00:55:30 3. new pin's first start meets the record
00:55:32 start cold
00:57:16 failed gateway exited during cold: 1
2026-12-31T00:55:38.420620024Z cannot verify Gateway ownership from this process at /srv/gateway-home/.openclaw/tmp/openclaw-1000/gateway.state.lock. Legacy holder 7 has no PID namespace evidence. It may already have stopped. [...]

== 00:57:16 4. recover-lock: inspect, then confirm
{
  "present": true,
  "holders": [
    "/srv/gateway-home/.openclaw/tmp/openclaw-1000/state.b569bc86acc3899d.lock: holder 7 at unknown host, last renewed 116 s ago. Stop the holder before retrying.",
    "/srv/gateway-home/.openclaw/tmp/openclaw-1000/gateway.state.lock: holder 7 at unknown host, last renewed 116 s ago. Stop the holder before retrying.",
    "SQLite Gateway owner lease: holder 7 at 8403b4c9c602, last renewed 115 s ago. Stop the holder before retrying."
  ],
  "confirmation": "084042f1aaec66749f240a241e1d4d88ece78965d2bb96259c0be3b94c591470"
}
{
  "recovered": true,
  "removed": 3
}

== 00:57:21 5. new pin's first start after recovery
00:57:23 start cold
00:57:50 ready cold
```

The refusal is the one the production roll met (`Legacy holder 7`): it names the record within 6 s of the start, and the gateway exits about 95 s later once its ownership wait runs out. Recovery removed both lock files and the database owner lease, and the next start reached ready in 27 s. An earlier run with a different container home gave the same result.

**Learned on the way.** `recover-lock` refuses to run when `$HOME` is writable by group or others. The first attempt made the throwaway home with a umask of 002 and stopped at step 4; the script now creates it with mode 700.

**Not run.** The production state itself was not used, and the refusal was produced by SIGKILL rather than by whatever left the record on the real roll. Whether 2026.12.12 should take over such a record when its holder is provably gone is a question for upstream, not answered here.
