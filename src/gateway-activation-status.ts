// Container activation entry: answers the gateway port with "starting" from Doctor until the gateway binds.
import fs from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { getRuntimeConfig } from "./config/config.js";
import {
  ACTIVATION_COMMAND_OPTIONS_ENV,
  ACTIVATION_CONTROL_SOCKET_ENV,
  ACTIVATION_RELEASE_REPLY,
  ACTIVATION_RELEASE_REQUEST,
} from "./gateway/activation-status-release.js";
import {
  startGatewayActivationStatus,
  type GatewayActivationStatus,
} from "./gateway/activation-status-server.js";
import { isMainModule } from "./infra/is-main.js";

/** Longest a stranded listener may outlive its activation; a gateway binds long before this. */
const ACTIVATION_STATUS_MAX_LIFETIME_MS = 2 * 60 * 60 * 1000;

export async function startContainerActivationStatus(params: {
  commandOptions: readonly string[];
  progressFile?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<GatewayActivationStatus | undefined> {
  const env = params.env ?? process.env;
  const cfg = getRuntimeConfig({
    pin: false,
    skipPluginValidation: true,
    skipShellEnvFallback: true,
  });
  return await startGatewayActivationStatus({
    cfg,
    env,
    commandOptions: params.commandOptions,
    ...(params.progressFile ? { progressFile: params.progressFile } : {}),
    log: (message) => process.stderr.write(`${message}\n`),
  });
}

/**
 * Runs as its own process so it can outlive the entrypoint's exec into the gateway. It binds the
 * port, then opens the control socket the gateway asks to release it through just before binding.
 * A missing control socket after this process exits means it bound nothing.
 */
function parseCommandOptions(raw: string | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

export async function runContainerActivationStatus(): Promise<void> {
  const controlSocket = process.env[ACTIVATION_CONTROL_SOCKET_ENV]?.trim();
  if (!controlSocket) {
    return;
  }
  const commandOptions = parseCommandOptions(process.env[ACTIVATION_COMMAND_OPTIONS_ENV]);
  const progressFile = process.env.OPENCLAW_ACTIVATION_PROGRESS_FILE;
  const status = await startContainerActivationStatus({
    commandOptions,
    progressFile,
  }).catch((error: unknown) => {
    process.stderr.write(
      `activation status: skipped; ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return undefined;
  });
  if (!status) {
    return;
  }
  const control = net.createServer();
  const release = async () => {
    control.close();
    fs.rmSync(controlSocket, { force: true });
    if (progressFile) {
      fs.rmSync(progressFile, { force: true });
    }
    await status.close();
  };
  const lifetime = setTimeout(
    () => void release().then(() => process.exit(0)),
    ACTIVATION_STATUS_MAX_LIFETIME_MS,
  );
  lifetime.unref();
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => void release().then(() => process.exit(0)));
  }
  control.on("connection", (socket) => {
    socket.setEncoding("utf8");
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: string) => {
      if (!chunk.includes(ACTIVATION_RELEASE_REQUEST)) {
        return;
      }
      void release().then(() => {
        socket.end(`${ACTIVATION_RELEASE_REPLY}\n`, () => process.exit(0));
      });
    });
  });
  fs.rmSync(controlSocket, { force: true });
  await new Promise<void>((resolve, reject) => {
    control.once("error", reject);
    control.listen(controlSocket, () => {
      control.off("error", reject);
      resolve();
    });
  });
}

if (isMainModule({ currentFile: fileURLToPath(import.meta.url) })) {
  void runContainerActivationStatus().catch((error: unknown) => {
    process.stderr.write(
      `activation status: stopped; ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(0);
  });
}
