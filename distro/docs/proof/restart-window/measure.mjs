#!/usr/bin/env node
// Measures how long a Núcleo gateway image serves nothing across a restart (azuretek/nucleo#418).
// Usage: node distro/docs/proof/restart-window/measure.mjs IMAGE [RUNS]
// Needs docker and the repository checkout. Starts the image the way distro/scripts/stop-resume-check.mjs does,
// polls the gateway every 100 ms, and for each kind of restart prints when the listener stopped answering,
// when it answered again, and when it was ready to admit traffic again. Prints one JSON line per run.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const image = process.argv[2];
const runs = Number(process.argv[3] ?? 3);
if (!image || !(runs >= 1)) {
  console.error("usage: measure.mjs IMAGE [RUNS]");
  process.exit(2);
}
const STOP_S = 30;
const POLL_MS = 100;
const work = mkdtempSync(join(tmpdir(), "nucleo-restart-window-"));
const state = join(work, "state");
const name = "nucleo-restart-window-" + process.pid;
const docker = (...args) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const sleep = (ms) =>
  new Promise((r) => {
    setTimeout(r, ms);
  });
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

let port;
let scheme;
const tcpOpen = () =>
  new Promise((resolve) => {
    const s = connect({ host: "127.0.0.1", port });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(POLL_MS * 5, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
const get = (path, useScheme = scheme) =>
  new Promise((resolve) => {
    const req = (useScheme === "https" ? httpsRequest : httpRequest)(
      { host: "127.0.0.1", port, path, method: "GET", rejectUnauthorized: false, timeout: 1000 },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.once("timeout", () => req.destroy());
    req.once("error", () => resolve(false));
    req.end();
  });

// One sample: is the port accepting, is /healthz 200, is /readyz 200.
const sample = async () => {
  const [tcp, health, ready] = await Promise.all([tcpOpen(), get("/healthz"), get("/readyz")]);
  return { t: Date.now(), tcp, health, ready };
};

async function untilReady(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    for (const s of ["http", "https"]) {
      if (await get("/readyz", s)) {
        scheme = s;
        return;
      }
    }
    await sleep(250);
  }
  throw new Error("the gateway was not ready within " + ms / 1000 + " s");
}

// Runs one restart. `act` performs it; sampling runs from just before until ready again.
async function measure(kind, act) {
  const samples = [];
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      samples.push(await sample());
      await sleep(POLL_MS);
    }
  })();
  await sleep(1000);
  const t0 = Date.now();
  const acted = await act();
  const end = Date.now() + 900_000;
  // Ready again means ready after the listener went away, or, if it never did, ready after the act settled.
  while (Date.now() < end) {
    await sleep(POLL_MS);
    const after = samples.filter((s) => s.t > t0);
    const firstDown = after.find((s) => !s.ready);
    if (firstDown && after.some((s) => s.t > firstDown.t && s.ready)) {
      break;
    }
    if (!firstDown && acted.settled && Date.now() - acted.settled > 60_000) {
      break;
    }
  }
  stop = true;
  await loop;
  const after = samples.filter((s) => s.t >= t0);
  const firstAt = (pred, from = t0) => after.find((s) => s.t >= from && pred(s))?.t;
  const tcpDown = firstAt((s) => !s.tcp);
  const healthDown = firstAt((s) => !s.health);
  const readyDown = firstAt((s) => !s.ready);
  const sec = (t) => (t === undefined ? null : Number(((t - t0) / 1000).toFixed(1)));
  const result = {
    kind,
    image,
    stopSeconds: acted.stopSeconds ?? null,
    readyLostAt: sec(readyDown),
    listenerClosedAt: sec(tcpDown),
    healthLostAt: sec(healthDown),
    listenerBackAt: tcpDown === undefined ? null : sec(firstAt((s) => s.tcp, tcpDown)),
    healthBackAt: healthDown === undefined ? null : sec(firstAt((s) => s.health, healthDown)),
    readyBackAt: readyDown === undefined ? null : sec(firstAt((s) => s.ready, readyDown)),
  };
  const back = readyDown === undefined ? undefined : firstAt((s) => s.ready, readyDown);
  result.notReadySeconds =
    readyDown === undefined || back === undefined
      ? null
      : Number(((back - readyDown) / 1000).toFixed(1));
  const healthBack = healthDown === undefined ? undefined : firstAt((s) => s.health, healthDown);
  result.darkSeconds =
    healthDown === undefined || healthBack === undefined
      ? 0
      : Number(((healthBack - healthDown) / 1000).toFixed(1));
  console.log(JSON.stringify(result));
  return result;
}

async function main() {
  port = await freePort();
  execFileSync("mkdir", ["-p", state]);
  const config = {
    browser: { enabled: false },
    update: { checkOnStart: false },
    discovery: { mdns: { mode: "off" } },
    gateway: {
      mode: "local",
      bind: "loopback",
      port,
      auth: { mode: "none" },
      controlUi: { enabled: false },
      tailscale: { mode: "off" },
    },
    plugins: { enabled: true, entries: { browser: { enabled: false } } },
  };
  writeFileSync(join(state, "openclaw.json"), JSON.stringify(config, null, 2));
  execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--user",
      "0",
      "--entrypoint",
      "sh",
      "-v",
      state + ":/s",
      image,
      "-c",
      "chown -R 1000:1000 /s && chmod 700 /s",
    ],
    { stdio: "ignore" },
  );
  docker(
    "run",
    "-d",
    "--name",
    name,
    "--network",
    "host",
    "--stop-timeout",
    String(STOP_S),
    "-e",
    "OPENCLAW_STOP_TIMEOUT_MS=" + STOP_S * 1000,
    "-e",
    "OPENCLAW_STATE_DIR=/state",
    "-v",
    state + ":/state",
    image,
  );
  const t = Date.now();
  await untilReady(900_000);
  console.log(
    JSON.stringify({
      kind: "first-start",
      readySeconds: Number(((Date.now() - t) / 1000).toFixed(1)),
      scheme,
    }),
  );

  const kinds = {
    // A planned restart of the container: SIGTERM, drain, exit, start again.
    "stop-start": async () => {
      const s = Date.now();
      docker("stop", name);
      const stopSeconds = Number(((Date.now() - s) / 1000).toFixed(1));
      docker("start", name);
      return { stopSeconds, settled: Date.now() };
    },
    // The gateway's own in-process restart, as a config change that needs a restart triggers it.
    "in-process": async () => {
      docker("kill", "-s", "USR2", name);
      return { settled: Date.now() };
    },
    // A crash: the process is killed and the runtime starts it again.
    crash: async () => {
      docker("kill", "-s", "KILL", name);
      docker("start", name);
      return { settled: Date.now() };
    },
  };
  for (let i = 0; i < runs; i++) {
    for (const [kind, act] of Object.entries(kinds)) {
      await untilReady(900_000);
      await sleep(5000);
      await measure(kind, act);
    }
  }
}

main()
  .catch((err) => {
    console.error("measure failed: " + err.message);
    try {
      console.error(
        execFileSync("sh", ["-c", "docker logs --tail 60 " + name + " 2>&1"], { encoding: "utf8" }),
      );
    } catch {}
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    } catch {}
    try {
      execFileSync(
        "docker",
        [
          "run",
          "--rm",
          "--user",
          "0",
          "--entrypoint",
          "sh",
          "-v",
          work + ":/w",
          image,
          "-c",
          "rm -rf /w/state",
        ],
        { stdio: "ignore" },
      );
    } catch {}
    rmSync(work, { recursive: true, force: true });
  });
