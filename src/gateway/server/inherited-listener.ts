// Process-lifetime owner of a gateway listening socket inherited from a supervisor.
import type { Server as HttpServer } from "node:http";
import net, { type AddressInfo, type Socket } from "node:net";
import { isLoopbackAddress, isLoopbackHost } from "../net.js";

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
const DEFAULT_INHERITED_LISTENER_HOLD: InheritedListenerHold = {
  maxConnections: 511,
  timeoutMs: 30_000,
};

type InheritedListener = {
  server: net.Server;
  ready: Promise<AddressInfo>;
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
    ready: new Promise<AddressInfo>((resolve, reject) => {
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
        resolve(address);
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

const WILDCARD_HOSTS = new Set(["0.0.0.0", "::"]);

/**
 * Whether a socket listening on `address` exposes no more than the configured bind host. Every
 * startup check that depends on exposure (auth on a non-loopback bind, Control UI origins)
 * reads the configured host, so a socket on a wider address would skip them.
 */
function inheritedAddressMatchesHost(address: string, host: string): boolean {
  const listening = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  if (listening === host) {
    return true;
  }
  if (isLoopbackHost(host)) {
    return isLoopbackAddress(listening);
  }
  // Both wildcards expose every interface, and a supervisor's port-only socket is often `::`.
  return WILDCARD_HOSTS.has(host) && WILDCARD_HOSTS.has(listening);
}

/** Serve an HTTP server generation on an inherited listening socket that outlives it. */
export async function attachInheritedGatewayListener(params: {
  httpServer: HttpServer;
  fd: number;
  /** The configured bind host; the socket must listen on it, or on loopback for a loopback host. */
  host: string;
  port: number;
  /** Applies when the descriptor is first served; later generations share that holder. */
  hold?: InheritedListenerHold;
}): Promise<void> {
  const { httpServer, fd, host, port, hold = DEFAULT_INHERITED_LISTENER_HOLD } = params;
  const listener = openInheritedListener(fd, hold);
  const inherited = await listener.ready;
  if (inherited.port !== port) {
    throw new Error(
      `inherited socket on descriptor ${fd} listens on port ${inherited.port}, not the configured port ${port}`,
    );
  }
  if (!inheritedAddressMatchesHost(inherited.address, host)) {
    throw new Error(
      `inherited socket on descriptor ${fd} listens on ${inherited.address}, not the configured host ${host}`,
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
