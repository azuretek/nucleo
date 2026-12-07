// The gateway's side of the activation handoff: free the "starting" listener just before binding.
import net from "node:net";

/** Set by docker-entrypoint.mjs: the control socket of the listener answering during activation. */
export const ACTIVATION_CONTROL_SOCKET_ENV = "OPENCLAW_ACTIVATION_CONTROL_SOCKET";
/** Gateway command options the activation listener needs to resolve the same port and bind. */
export const ACTIVATION_COMMAND_OPTIONS_ENV = "OPENCLAW_ACTIVATION_COMMAND_OPTIONS";
export const ACTIVATION_RELEASE_REQUEST = "release";
export const ACTIVATION_RELEASE_REPLY = "released";
const RELEASE_TIMEOUT_MS = 5_000;

type BootListener = { close: () => Promise<void> };
let bootListener: BootListener | undefined;

/** The gateway's own pre-bind listener; the bind frees it exactly like the activation listener. */
export function registerGatewayBootListener(listener: BootListener): () => void {
  bootListener = listener;
  return () => {
    if (bootListener === listener) {
      bootListener = undefined;
    }
  };
}

/**
 * Asks the activation listener to free the gateway port and waits until it has, bounded so a
 * stranded or missing listener never holds startup; the bind's own EADDRINUSE retry covers the
 * rest. The request is made once per process: an in-process restart has nothing to release.
 */
export async function releaseGatewayActivationListener(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = RELEASE_TIMEOUT_MS,
): Promise<"released" | "absent" | "unanswered"> {
  const local = bootListener;
  bootListener = undefined;
  await local?.close();
  const socketPath = env[ACTIVATION_CONTROL_SOCKET_ENV]?.trim();
  delete env[ACTIVATION_CONTROL_SOCKET_ENV];
  delete env[ACTIVATION_COMMAND_OPTIONS_ENV];
  if (!socketPath) {
    return local ? "released" : "absent";
  }
  return await new Promise((resolve) => {
    let reply = "";
    let settled = false;
    const finish = (result: "released" | "absent" | "unanswered") => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(result);
      }
    };
    const socket = net.createConnection(socketPath);
    const timer = setTimeout(() => finish("unanswered"), timeoutMs);
    timer.unref();
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${ACTIVATION_RELEASE_REQUEST}\n`));
    socket.on("data", (chunk: string) => {
      reply += chunk;
      if (reply.includes(ACTIVATION_RELEASE_REPLY)) {
        finish("released");
      }
    });
    socket.on("error", (error: NodeJS.ErrnoException) =>
      finish(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "absent" : "unanswered"),
    );
    socket.on("close", () =>
      finish(reply.includes(ACTIVATION_RELEASE_REPLY) ? "released" : "unanswered"),
    );
  });
}
