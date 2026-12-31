// Process-lifetime owner of a gateway listening socket inherited from a supervisor.
import type { Server as HttpServer } from "node:http";
import net, { type Socket } from "node:net";

/** Names the descriptor of a listening socket the gateway serves on instead of binding its port. */
export const GATEWAY_LISTEN_FD_ENV = "OPENCLAW_GATEWAY_LISTEN_FD";

/** Reads the inherited listener descriptor; unset means the gateway binds its configured address. */
export function resolveInheritedGatewayListenFd(
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const raw = env[GATEWAY_LISTEN_FD_ENV]?.trim();
  if (!raw) {
    return undefined;
  }
  const fd = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  // Descriptors 0 to 2 are stdio, never a listening socket a supervisor passes.
  if (!Number.isSafeInteger(fd) || fd < 3) {
    throw new Error(
      `${GATEWAY_LISTEN_FD_ENV} must name an inherited listening socket descriptor (3 or above), got "${raw}"`,
    );
  }
  return fd;
}

/** How many connections the holder keeps waiting between server generations, and for how long. */
export type InheritedListenerHold = {
  /** A connection beyond this many waiting ones is closed at once, as a full backlog refuses it. */
  maxConnections: number;
  /** A waiting connection no generation has taken by then is closed, so the client can retry. */
  timeoutMs: number;
};

// Node's default listen backlog, and the gateway's 30 second stop budget: a generation that is
// not serving by then is not coming, and a client is better off reconnecting than waiting on.
export const DEFAULT_INHERITED_LISTENER_HOLD: InheritedListenerHold = {
  maxConnections: 511,
  timeoutMs: 30_000,
};

type InheritedListener = {
  server: net.Server;
  ready: Promise<number>;
  hold: InheritedListenerHold;
  target?: HttpServer;
  /** Connections waiting for the next generation, each with the timer that closes it. */
  queued: Map<Socket, NodeJS.Timeout>;
};

// One holder per descriptor for the life of the process. Closing a server generation
// detaches it from the holder instead of closing the socket, so the port never goes dark.
const inheritedListeners = new Map<number, InheritedListener>();
const forwardedSockets = new WeakMap<HttpServer, Set<Socket>>();

function ignoreQueuedSocketError() {}

function forwardSocket(target: HttpServer, socket: Socket): void {
  let sockets = forwardedSockets.get(target);
  if (!sockets) {
    sockets = new Set();
    forwardedSockets.set(target, sockets);
  }
  const tracked = sockets;
  tracked.add(socket);
  socket.once("close", () => tracked.delete(socket));
  socket.off("error", ignoreQueuedSocketError);
  // http and https servers both take raw sockets through their own connection listener,
  // so TLS, upgrades and peer addresses behave exactly as on a socket they accepted.
  target.emit("connection", socket);
  socket.resume();
}

function openInheritedListener(fd: number, hold: InheritedListenerHold): InheritedListener {
  const existing = inheritedListeners.get(fd);
  if (existing) {
    return existing;
  }
  const server = net.createServer();
  const listener: InheritedListener = {
    server,
    hold,
    queued: new Map(),
    ready: new Promise<number>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        inheritedListeners.delete(fd);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        const address = server.address();
        if (!address || typeof address === "string") {
          inheritedListeners.delete(fd);
          server.close();
          reject(new Error(`inherited descriptor ${fd} is not a TCP listening socket`));
          return;
        }
        resolve(address.port);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen({ fd });
    }),
  };
  server.on("connection", (socket) => {
    if (listener.target) {
      forwardSocket(listener.target, socket);
      return;
    }
    // Between generations the connection waits, paused, for the next server to attach,
    // within the hold: past it the connection is closed rather than held in memory unbounded.
    socket.on("error", ignoreQueuedSocketError);
    if (listener.queued.size >= listener.hold.maxConnections) {
      socket.destroy();
      return;
    }
    socket.pause();
    const timer = setTimeout(() => socket.destroy(), listener.hold.timeoutMs);
    timer.unref();
    listener.queued.set(socket, timer);
    socket.once("close", () => {
      clearTimeout(timer);
      listener.queued.delete(socket);
    });
  });
  // Like a bound listener, the socket keeps the process alive only while a server serves on it.
  server.unref();
  inheritedListeners.set(fd, listener);
  return listener;
}

/** Serve an HTTP server generation on an inherited listening socket that outlives it. */
export async function attachInheritedGatewayListener(params: {
  httpServer: HttpServer;
  fd: number;
  port: number;
  /** Applies when the descriptor is first served; later generations share that holder. */
  hold?: InheritedListenerHold;
}): Promise<void> {
  const { httpServer, fd, port, hold = DEFAULT_INHERITED_LISTENER_HOLD } = params;
  const listener = openInheritedListener(fd, hold);
  const inheritedPort = await listener.ready;
  if (inheritedPort !== port) {
    throw new Error(
      `inherited socket on descriptor ${fd} listens on port ${inheritedPort}, not the configured port ${port}`,
    );
  }
  // A newer generation supersedes any server that did not close; the socket itself stays open.
  listener.target = httpServer;
  listener.server.ref();
  httpServer.once("close", () => {
    if (listener.target === httpServer) {
      listener.target = undefined;
      listener.server.unref();
    }
  });
  // http.Server starts connection tracking, which drives request timeouts and
  // closeAllConnections(), from its listening event; a server that never binds must emit it.
  httpServer.emit("listening");
  for (const [socket, timer] of listener.queued) {
    clearTimeout(timer);
    listener.queued.delete(socket);
    forwardSocket(httpServer, socket);
  }
}

/**
 * Resolve once every connection forwarded to this server has closed. A server that never
 * bound does not count those connections itself, so its close() returns before they drain.
 */
export async function waitForInheritedGatewayConnections(httpServer: HttpServer): Promise<void> {
  const sockets = forwardedSockets.get(httpServer);
  if (!sockets) {
    return;
  }
  const open = Array.from(sockets).filter((socket) => !socket.closed);
  await Promise.all(
    open.map(
      (socket) =>
        new Promise<void>((resolve) => {
          socket.once("close", () => resolve());
        }),
    ),
  );
}
