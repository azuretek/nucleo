# Restart window

Evidence for [RESTART-WINDOW.md](../../RESTART-WINDOW.md): how long a Núcleo gateway image serves nothing across a restart.

`measure.mjs` starts the image the way `distro/scripts/stop-resume-check.mjs` does, with an empty state directory, polls the port, `/healthz` and `/readyz` every 100 ms, and performs three kinds of restart in turn: a container stop and start, the gateway's own restart (SIGUSR2), and a crash (`SIGKILL`, then a start). Times are seconds from the moment the restart was triggered. `darkSeconds` is how long `/healthz` failed, and `notReadySeconds` how long `/readyz` did.

```bash
node distro/docs/proof/restart-window/measure.mjs ghcr.io/azuretek/nucleo-gateway:0.0.1-dev.199 3
```

Output on 2026-12-31, image `0.0.1-dev.199`, on an otherwise idle Linux host:

```
{"kind":"first-start","readySeconds":11.9,"scheme":"http"}
{"kind":"stop-start","stopSeconds":0.6,"readyLostAt":0.7,"listenerClosedAt":0.7,"healthLostAt":0.7,"listenerBackAt":9.5,"healthBackAt":9.5,"readyBackAt":11.6,"notReadySeconds":10.9,"darkSeconds":8.7}
{"kind":"in-process","stopSeconds":null,"readyLostAt":0,"listenerClosedAt":0.1,"healthLostAt":0.1,"listenerBackAt":4.1,"healthBackAt":4.1,"readyBackAt":5.2,"notReadySeconds":5.2,"darkSeconds":3.9}
{"kind":"crash","stopSeconds":null,"readyLostAt":0.4,"listenerClosedAt":0.4,"healthLostAt":0.4,"listenerBackAt":7.9,"healthBackAt":7.9,"readyBackAt":9.8,"notReadySeconds":9.5,"darkSeconds":7.6}
{"kind":"stop-start","stopSeconds":0.6,"readyLostAt":0.8,"listenerClosedAt":0.8,"healthLostAt":0.8,"listenerBackAt":8.8,"healthBackAt":8.8,"readyBackAt":10.7,"notReadySeconds":9.9,"darkSeconds":8}
{"kind":"in-process","stopSeconds":null,"readyLostAt":0,"listenerClosedAt":0.1,"healthLostAt":0.1,"listenerBackAt":4.1,"healthBackAt":4.1,"readyBackAt":5.2,"notReadySeconds":5.2,"darkSeconds":3.9}
{"kind":"crash","stopSeconds":null,"readyLostAt":0.4,"listenerClosedAt":0.4,"healthLostAt":0.4,"listenerBackAt":8.8,"healthBackAt":8.8,"readyBackAt":11.5,"notReadySeconds":11.1,"darkSeconds":8.4}
{"kind":"stop-start","stopSeconds":1.8,"readyLostAt":2,"listenerClosedAt":2,"healthLostAt":2,"listenerBackAt":11.3,"healthBackAt":11.3,"readyBackAt":17.1,"notReadySeconds":15.1,"darkSeconds":9.4}
{"kind":"in-process","stopSeconds":null,"readyLostAt":0.1,"listenerClosedAt":null,"healthLostAt":null,"listenerBackAt":null,"healthBackAt":null,"readyBackAt":0.2,"notReadySeconds":0.1,"darkSeconds":0}
{"kind":"crash","stopSeconds":null,"readyLostAt":1.2,"listenerClosedAt":1.2,"healthLostAt":1.2,"listenerBackAt":20.5,"healthBackAt":20.5,"readyBackAt":23.6,"notReadySeconds":22.4,"darkSeconds":19.3}
```

The `image` field, the same on every line, is left out above. The third SIGUSR2 run never closed the listener; the container's log was not kept, so whether that signal restarted the gateway is unknown, and the design does not rely on it.

Not measured: a production-sized state directory, which starts far more slowly (#158, #167, #178), and anything on macOS or Windows.
