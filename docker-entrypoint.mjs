// Image activation owns unattended retained-volume repair; ordinary CLI startup only admits state.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getCommandOptionsWithRootOptions } from "./cli-root-options.mjs";
import {
  GATEWAY_RUN_BOOLEAN_FLAGS,
  GATEWAY_RUN_VALUE_FLAGS,
  isForegroundGatewayRunArgv,
} from "./gateway-run-argv.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const command = process.argv.slice(2);

function executable(name) {
  const candidates = name.includes(path.sep)
    ? [path.resolve(name)]
    : (process.env.PATH ?? "").split(path.delimiter).map((dir) => path.resolve(dir, name));
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) {
        return fs.realpathSync(candidate);
      }
    } catch {
      // Match normal PATH lookup; exec reports an unavailable command below.
    }
  }
  return undefined;
}

function gatewayInvocation(program) {
  if (!command.length) {
    throw new Error("Docker entrypoint requires a command");
  }
  let argv;
  if (program === fs.realpathSync(process.execPath) && command[1]) {
    let entry;
    try {
      entry = fs.realpathSync(command[1]);
    } catch {
      return undefined;
    }
    if (
      !["openclaw.mjs", "dist/index.js", "dist/entry.js", "dist/entry.mjs"].some(
        (file) => entry === path.join(root, file),
      )
    ) {
      return undefined;
    }
    argv = [process.execPath, entry, ...command.slice(2)];
  } else if (program === path.join(root, "openclaw.mjs")) {
    argv = [process.execPath, program, ...command.slice(1)];
  } else {
    return undefined;
  }
  if (!isForegroundGatewayRunArgv(argv)) {
    return undefined;
  }
  const options = getCommandOptionsWithRootOptions(argv, {
    commandPath: ["gateway"],
    booleanFlags: [...GATEWAY_RUN_BOOLEAN_FLAGS],
    valueFlags: [...GATEWAY_RUN_VALUE_FLAGS],
    mode: "command-path",
  });
  // Reset owns deletion before initialization; do not migrate state it will discard.
  return options && !options.commandOptions.includes("--reset") ? options : undefined;
}

// The gateway port answers "starting" from the start of activation repairs until the gateway binds
// it, so a client fails fast with a reason instead of finding nothing listening. The listener is its
// own process (reparented to tini) because it outlives this one's exec into the gateway, which asks
// it to free the port through a control socket just before binding. Best effort throughout:
// activation never waits long on it and never fails for it.
const ACTIVATION_STATUS_READY_TIMEOUT_MS = 20_000;
const ACTIVATION_STATUS_RELEASE_TIMEOUT_MS = 5_000;

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function startActivationStatus(invocation, progressFile) {
  if (
    process.env.OPENCLAW_ACTIVATION_STATUS === "0" ||
    invocation.rootOptions.length > 0 ||
    invocation.commandOptions.includes("--dev")
  ) {
    return undefined;
  }
  const entry = path.join(root, "dist", "gateway-activation-status.js");
  if (!fs.existsSync(entry)) {
    return undefined;
  }
  const controlSocket = path.join(os.tmpdir(), `openclaw-activation-${process.pid}.sock`);
  fs.rmSync(controlSocket, { force: true });
  try {
    const launcher = spawn(
      "/bin/sh",
      ["-c", '"$1" "$0" >&2 </dev/null & echo $!', entry, process.execPath],
      {
        stdio: ["ignore", "pipe", "inherit"],
        env: {
          ...process.env,
          OPENCLAW_ACTIVATION_CONTROL_SOCKET: controlSocket,
          OPENCLAW_ACTIVATION_COMMAND_OPTIONS: JSON.stringify(invocation.commandOptions),
          OPENCLAW_ACTIVATION_PROGRESS_FILE: progressFile,
        },
      },
    );
    let output = "";
    launcher.stdout.on("data", (chunk) => {
      output += chunk;
    });
    await new Promise((resolve, reject) => {
      launcher.once("error", reject);
      launcher.once("close", resolve);
    });
    const pid = Number(output.trim());
    if (!Number.isInteger(pid) || pid <= 0) {
      return undefined;
    }
    // Ready once it has bound and opened its control socket; gone means it bound nothing.
    const deadline = Date.now() + ACTIVATION_STATUS_READY_TIMEOUT_MS;
    while (!fs.existsSync(controlSocket) && isAlive(pid) && Date.now() < deadline) {
      await delay(50);
    }
    return fs.existsSync(controlSocket) ? { controlSocket, pid } : undefined;
  } catch (error) {
    console.error(
      `OpenClaw activation status unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

// Frees the port when the gateway will not start after all.
async function stopActivationStatus(status) {
  if (!status) {
    return;
  }
  const net = await import("node:net");
  const released = await new Promise((resolve) => {
    const socket = net.createConnection(status.controlSocket);
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, ACTIVATION_STATUS_RELEASE_TIMEOUT_MS);
    socket.on("connect", () => socket.write("release\n"));
    socket.on("data", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  if (!released && isAlive(status.pid)) {
    process.kill(status.pid, "SIGTERM");
  }
}

try {
  const program = command[0] && executable(command[0]);
  if (!program) {
    console.error("OpenClaw container activation command was not found");
    process.exit(127);
  }
  const invocation = gatewayInvocation(program);
  let gatewayEnv = process.env;
  if (invocation) {
    let interrupted;
    let child;
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"]) {
      process.on(signal, () => {
        interrupted ??= signal;
        // Doctor's maintenance barriers own INT/TERM; HUP/QUIT must use that drain too.
        child?.kill(signal === "SIGHUP" || signal === "SIGQUIT" ? "SIGTERM" : signal);
      });
    }
    const progressFile = path.join(os.tmpdir(), `openclaw-activation-${process.pid}.json`);
    const status = await startActivationStatus(invocation, progressFile);
    child = interrupted
      ? undefined
      : spawn(
          process.execPath,
          [
            path.join(root, "openclaw.mjs"),
            ...invocation.rootOptions,
            "doctor",
            "--fix",
            "--non-interactive",
          ],
          {
            stdio: "inherit",
            env: {
              ...process.env,
              // Activation runs correctness repairs; full scans and diagnostics wait for maintenance.
              OPENCLAW_DOCTOR_ACTIVATION: "1",
              OPENCLAW_ACTIVATION_PROGRESS_FILE: progressFile,
            },
          },
        );
    let failure;
    child?.on("error", (error) => {
      failure = error;
    });
    const outcome = child
      ? await new Promise((resolve) =>
          child.once("close", (code, signal) => resolve({ code, signal })),
        )
      : { code: null, signal: interrupted };
    const signal = interrupted ?? outcome.signal;
    if (failure || signal || outcome.code !== 0) {
      await stopActivationStatus(status);
      fs.rmSync(progressFile, { force: true });
      if (failure) {
        throw failure;
      }
      process.exit(signal ? 128 + os.constants.signals[signal] : (outcome.code ?? 1));
    }
    if (status) {
      // The listener keeps answering while the gateway boots; the gateway frees it before binding.
      fs.writeFileSync(
        progressFile,
        JSON.stringify({ step: "Gateway startup", stepStartedAtMs: Date.now() }),
      );
      gatewayEnv = { ...process.env, OPENCLAW_ACTIVATION_CONTROL_SOCKET: status.controlSocket };
    } else {
      fs.rmSync(progressFile, { force: true });
    }
  }
  // Replace the adapter so tini continues to supervise the original command directly.
  process.execve(program, command, gatewayEnv);
} catch (error) {
  console.error(
    `OpenClaw container activation failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
