#!/usr/bin/env node
// Stops a gateway container mid-turn under a 30 second stop timeout and checks it exits on its own and resumes
// the turn on the next start (azuretek/nucleo#233). Usage: node distro/scripts/stop-resume-check.mjs IMAGE
// Needs docker and the repository checkout (for the mock model server); prints each step and exits non-zero on
// the first check that fails.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { applyMockOpenAiModelConfig } from "../../scripts/e2e/lib/fixtures/mock-openai-config.mjs";

const image = process.argv[2];
if (!image) {
  console.error("usage: stop-resume-check.mjs IMAGE");
  process.exit(2);
}
const STOP_S = 30;
const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const work = mkdtempSync(join(tmpdir(), "nucleo-stop-resume-"));
const state = join(work, "state");
const name = "nucleo-stop-resume-" + process.pid;
const sessionKey = "agent:main:stop-resume-check";
const control = join(work, "control.json");
const requests = join(work, "requests.jsonl");
let mock;

const step = (m) => console.log("== " + m);
const fail = (m) => {
  throw new Error(m);
};
const docker = (...args) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const allLogs = () => {
  try {
    return execFileSync("sh", ["-c", "docker logs " + name + " 2>&1"], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch {
    return "";
  }
};
const sleep = (ms) =>
  new Promise((r) => {
    setTimeout(r, ms);
  });
async function until(what, ms, test) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (test()) {
      return;
    }
    await sleep(500);
  }
  fail("timed out after " + ms / 1000 + " s waiting for " + what);
}
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const requestCount = () =>
  existsSync(requests)
    ? readFileSync(requests, "utf8")
        .split("\n")
        .filter((l) => l.includes("/v1/responses")).length
    : 0;

async function main() {
  const mockPort = await freePort();
  const gatewayPort = await freePort();
  writeFileSync(control, JSON.stringify({ hold: true, text: "resumed after restart" }));
  mock = spawn(process.execPath, [join(repo, "scripts/e2e/mock-openai-server.mjs")], {
    env: {
      ...process.env,
      MOCK_PORT: String(mockPort),
      MOCK_RESPONSE_CONTROL: control,
      MOCK_REQUEST_LOG: requests,
    },
    stdio: "inherit",
  });
  await until("the mock model server", 30_000, () => {
    try {
      execFileSync("curl", ["-fs", "http://127.0.0.1:" + mockPort + "/health"], {
        stdio: "ignore",
      });
      return true;
    } catch {
      return false;
    }
  });

  execFileSync("mkdir", ["-p", state]);
  const config = {
    browser: { enabled: false },
    update: { checkOnStart: false },
    discovery: { mdns: { mode: "off" } },
    gateway: {
      mode: "local",
      bind: "loopback",
      port: gatewayPort,
      auth: { mode: "none" },
      controlUi: { enabled: false },
      tailscale: { mode: "off" },
    },
    plugins: { enabled: true, entries: { browser: { enabled: false } } },
  };
  applyMockOpenAiModelConfig(config, { mockPort });
  writeFileSync(join(state, "openclaw.json"), JSON.stringify(config, null, 2));
  // The gateway refuses a state folder others can write to, so it is handed to the image's user rather than opened up.
  execFileSync(
    "docker",
    ["run", "--rm", "--entrypoint", "sh", "-v", state + ":/s", image, "-c", "true"],
    { stdio: "ignore" },
  );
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

  const run = () =>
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
      "OPENAI_API_KEY=sk-mock",
      "-e",
      "OPENCLAW_STATE_DIR=/state",
      "-v",
      state + ":/state",
      image,
    );
  const healthy = () => {
    try {
      execFileSync("curl", ["-fsk", "https://127.0.0.1:" + gatewayPort + "/healthz"], {
        stdio: "ignore",
      });
      return true;
    } catch {
      try {
        execFileSync("curl", ["-fs", "http://127.0.0.1:" + gatewayPort + "/healthz"], {
          stdio: "ignore",
        });
        return true;
      } catch {
        return false;
      }
    }
  };

  step("start " + image + " with a " + STOP_S + " s stop timeout");
  run();
  await until(
    "the gateway to answer",
    600_000,
    () => healthy() && /\[gateway\] ready/.test(allLogs()),
  );
  const budget = allLogs().match(/shutdown budget at startup: .*/)?.[0];
  console.log(budget);
  if (!budget?.includes("source=OPENCLAW_STOP_TIMEOUT_MS=" + STOP_S * 1000 + "ms")) {
    fail("the gateway did not size its shutdown from OPENCLAW_STOP_TIMEOUT_MS");
  }

  step("start a turn and hold the model reply open");
  docker(
    "exec",
    "-d",
    name,
    "node",
    "openclaw.mjs",
    "agent",
    "--session-key",
    sessionKey,
    "--message",
    "hold this turn open",
  );
  await until("the model request", 120_000, () => requestCount() >= 1);

  step("stop the container mid-turn");
  const t0 = Date.now();
  docker("stop", name);
  const stopS = (Date.now() - t0) / 1000;
  const exit = docker("inspect", "-f", "{{.State.ExitCode}}", name).trim();
  console.log("stopped in " + stopS.toFixed(1) + " s, exit code " + exit);
  if (stopS >= STOP_S - 0.5) {
    fail(
      "the gateway was killed at the " + STOP_S + " s stop timeout instead of exiting on its own",
    );
  }
  if (exit === "137") {
    fail("the gateway was killed (exit 137)");
  }
  const down = allLogs();
  const marked = down.match(/shutdown restart resume: (\[.*\])/)?.[1];
  console.log("marked: " + marked);
  if (!marked || !/"marked":[1-9]/.test(marked)) {
    fail("shutdown did not mark the running turn for resume");
  }
  if (!/completed cleanly/.test(down)) {
    fail("shutdown did not complete cleanly");
  }

  step("release the model and start again");
  writeFileSync(control, JSON.stringify({ hold: false, text: "resumed after restart" }));
  docker("start", name);
  await until("the turn to resume", 600_000, () =>
    new RegExp(
      'restart resume outcome: \\{[^}]*"sessionKey":"' + sessionKey + '"[^}]*"outcome":"resumed"',
    ).test(allLogs()),
  );
  await until("the resumed turn to reach the model", 120_000, () => requestCount() >= 2);
  console.log(
    "resumed: the session's turn continued after the restart and reached the model again",
  );
  step("ok");
}

main()
  .catch((err) => {
    console.error("stop-resume-check failed: " + err.message);
    console.error("--- gateway log tail\n" + allLogs().split("\n").slice(-60).join("\n"));
    process.exitCode = 1;
  })
  .finally(() => {
    const keep = process.env.STOP_RESUME_LOG;
    if (keep) {
      writeFileSync(keep, allLogs());
    }
    try {
      execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    } catch {}
    mock?.kill();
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
