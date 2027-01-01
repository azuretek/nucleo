// Gateway HTTP server listen helper with retry and lock-aware errors.
import type { Server as HttpServer } from "node:http";
import { GatewayLockError } from "../../infra/gateway-lock.js";
import { sleep } from "../../utils.js";
import { attachInheritedGatewayListener, GATEWAY_LISTEN_FD_ENV } from "./inherited-listener.js";

const EADDRINUSE_MAX_RETRIES = 20;
const EADDRINUSE_RETRY_INTERVAL_MS = 500;

async function closeServerQuietly(httpServer: HttpServer): Promise<void> {
  await new Promise<void>((resolve) => {
    try {
      httpServer.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

/**
 * Listen on the configured gateway host/port, retrying transient EADDRINUSE windows, or serve on
 * a listening socket inherited from a supervisor, which stays open when this server closes.
 */
export async function listenGatewayHttpServer(params: {
  httpServer: HttpServer;
  bindHost: string;
  port: number;
  retryEaddrinuse?: boolean;
  serviceName?: string;
  endpointScheme?: "http" | "https" | "ws" | "wss";
  /** Descriptor of an inherited listening socket to serve on instead of binding. */
  inheritedListenFd?: number;
}) {
  const {
    httpServer,
    bindHost,
    port,
    retryEaddrinuse = true,
    serviceName = "gateway",
    endpointScheme = "ws",
    inheritedListenFd,
  } = params;
  if (inheritedListenFd !== undefined) {
    // No bind happens, so the exclusive bind no longer refuses a second gateway. State
    // ownership already refuses a second owner of the state before either one listens.
    try {
      await attachInheritedGatewayListener({
        httpServer,
        fd: inheritedListenFd,
        host: bindHost,
        port,
      });
    } catch (err) {
      throw new GatewayLockError(
        `failed to serve ${serviceName} on the socket inherited as descriptor ${inheritedListenFd} (${GATEWAY_LISTEN_FD_ENV}) for ${endpointScheme}://${bindHost}:${port}: ${String(err)}`,
        err,
      );
    }
    return;
  }
  const maxRetries = retryEaddrinuse ? EADDRINUSE_MAX_RETRIES : 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          httpServer.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          httpServer.off("error", onError);
          resolve();
        };
        httpServer.once("error", onError);
        httpServer.once("listening", onListening);
        try {
          httpServer.listen(port, bindHost);
        } catch (error) {
          httpServer.off("error", onError);
          httpServer.off("listening", onListening);
          throw error;
        }
      });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EADDRINUSE" && attempt < maxRetries) {
        // Port may still be in TIME_WAIT after a recent process exit; retry.
        await closeServerQuietly(httpServer);
        await sleep(EADDRINUSE_RETRY_INTERVAL_MS);
        continue;
      }
      if (code === "EADDRINUSE") {
        throw new GatewayLockError(
          `another ${serviceName} instance is already listening on ${endpointScheme}://${bindHost}:${port}`,
          err,
        );
      }
      throw new GatewayLockError(
        `failed to bind ${serviceName} socket on ${endpointScheme}://${bindHost}:${port}: ${String(err)}`,
        err,
      );
    }
  }
}
