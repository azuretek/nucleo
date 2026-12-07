// Answers the gateway port with "starting" from the start of a gateway boot until the gateway's own
// server binds, so an in-process restart or a boot outside container activation never leaves the
// port closed while sessions, plugins and transports load.
import { getRuntimeConfig } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  ACTIVATION_CONTROL_SOCKET_ENV,
  registerGatewayBootListener,
} from "./activation-status-release.js";
import {
  GATEWAY_ACTIVATION_BOOT_STEP,
  GATEWAY_BOOT_PENDING_REASON,
  startGatewayActivationStatus,
} from "./activation-status-server.js";

/** Set to "0" to keep the port closed until the gateway binds, as before. */
export const GATEWAY_BOOT_STATUS_ENV = "OPENCLAW_ACTIVATION_STATUS";

/**
 * Binds the gateway's port with the startup contract for the length of one boot and returns the
 * function that frees it. The bind frees it first, through releaseGatewayActivationListener.
 * Binds nothing while a container activation listener still holds the port, when a host override
 * means the listener cannot be reproduced, or under the test runner unless asked for.
 */
export async function startGatewayBootStatus(params: {
  port: number;
  bind?: string;
  host?: string;
  cfg?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  log?: (message: string) => void;
}): Promise<(() => Promise<void>) | undefined> {
  const env = params.env ?? process.env;
  if (
    env[GATEWAY_BOOT_STATUS_ENV] === "0" ||
    env[ACTIVATION_CONTROL_SOCKET_ENV]?.trim() ||
    params.host ||
    (env.VITEST && env.OPENCLAW_GATEWAY_BOOT_STATUS_IN_TESTS !== "1")
  ) {
    return undefined;
  }
  try {
    const cfg =
      params.cfg ??
      getRuntimeConfig({
        pin: false,
        skipPluginValidation: true,
        skipShellEnvFallback: true,
      });
    const stepStartedAtMs = (params.now ?? Date.now)();
    const status = await startGatewayActivationStatus({
      cfg,
      env,
      commandOptions: [
        "--port",
        String(params.port),
        ...(params.bind ? ["--bind", params.bind] : []),
      ],
      pendingReason: GATEWAY_BOOT_PENDING_REASON,
      progress: () => ({ step: GATEWAY_ACTIVATION_BOOT_STEP, stepStartedAtMs }),
      ...(params.now ? { now: params.now } : {}),
      log: (message) =>
        params.log?.(message.replace("while repairs run", "while the gateway loads")),
    });
    if (!status) {
      return undefined;
    }
    const unregister = registerGatewayBootListener(status);
    return async () => {
      unregister();
      await status.close();
    };
  } catch (error) {
    params.log?.(
      `activation status: skipped; ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}
