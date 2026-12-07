// Answers the gateway port while container activation repairs run, before the gateway exists.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { ErrorCodes, errorShape } from "../../packages/gateway-protocol/src/index.js";
import {
  gatewayStartupUnavailableDetails,
  GATEWAY_STARTUP_CLOSE_CODE,
  GATEWAY_STARTUP_CLOSE_REASON,
} from "../../packages/gateway-protocol/src/startup-unavailable.js";
import { resolveGatewayPort } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadGatewayTlsServerRuntime } from "../infra/tls/gateway.js";
import { classifyGatewayProbePath } from "./gateway-http-route-contracts.js";
import {
  defaultGatewayBindMode,
  isLoopbackAddress,
  isLoopbackHost,
  resolveGatewayBindHost,
  resolveGatewayListenHosts,
} from "./net.js";

/** Startup probes name this reason while activation repairs hold the gateway back. */
export const GATEWAY_ACTIVATION_PENDING_REASON = "activation-repairs";
/** Startup probes name this reason while the gateway process loads, before its own server binds. */
export const GATEWAY_BOOT_PENDING_REASON = "gateway-boot";
/** Clients retry a connect after this long; the startup protocol caps it at 2 s. */
const ACTIVATION_RETRY_AFTER_MS = 2_000;
const ACTIVATION_RETRY_AFTER_SECONDS = 5;

/** What a browser sees while activation repairs run; it reloads until the gateway answers. */
export const GATEWAY_ACTIVATION_PAGE =
  '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="5">' +
  "<title>Gateway starting</title></head><body><p>The gateway is starting: startup repairs are " +
  "running. This page reloads on its own.</p></body></html>";

export type GatewayActivationProgress = { step?: string; stepStartedAtMs?: number };

export type GatewayActivationStatusOptions = {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  /** Gateway command options after the command path, such as --port and --bind. */
  commandOptions: readonly string[];
  /** File the activation Doctor rewrites with its current step. */
  progressFile?: string;
  /** In-process progress, read when there is no progress file. */
  progress?: () => GatewayActivationProgress;
  /** The pending reason probes report; activation repairs unless the caller names another. */
  pendingReason?: string;
  now?: () => number;
  log?: (message: string) => void;
};

export type GatewayActivationStatus = {
  readonly hosts: readonly string[];
  readonly port: number;
  close: () => Promise<void>;
};

function readOptionValue(options: readonly string[], flag: string): string | undefined {
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index];
    if (option === flag) {
      return options[index + 1];
    }
    if (option?.startsWith(`${flag}=`)) {
      return option.slice(flag.length + 1);
    }
  }
  return undefined;
}

function resolveActivationPort(params: GatewayActivationStatusOptions): number | undefined {
  const option = readOptionValue(params.commandOptions, "--port");
  const port = option === undefined ? resolveGatewayPort(params.cfg, params.env) : Number(option);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

/** Reads the current activation step; a missing or partial file reports no step. */
export function readGatewayActivationProgress(file: string | undefined): GatewayActivationProgress {
  if (!file) {
    return {};
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return {
      ...(typeof parsed.step === "string" ? { step: parsed.step } : {}),
      ...(typeof parsed.stepStartedAtMs === "number"
        ? { stepStartedAtMs: parsed.stepStartedAtMs }
        : {}),
    };
  } catch {
    return {};
  }
}

/** The body every probe and HTTP route answers while activation repairs run. */
export function gatewayActivationProbeBody(params: {
  startedAtMs: number;
  nowMs: number;
  progress: GatewayActivationProgress;
  includeDetails: boolean;
  pendingReason?: string;
}): Record<string, unknown> {
  const base = {
    ok: false,
    status: "starting",
    pendingReason: params.pendingReason ?? GATEWAY_ACTIVATION_PENDING_REASON,
  };
  if (!params.includeDetails) {
    return base;
  }
  return {
    ...base,
    uptimeMs: Math.max(0, params.nowMs - params.startedAtMs),
    ...(params.progress.step ? { step: params.progress.step } : {}),
    ...(params.progress.stepStartedAtMs !== undefined
      ? { stepElapsedMs: Math.max(0, params.nowMs - params.progress.stepStartedAtMs) }
      : {}),
  };
}

/** The step name the entrypoint writes once repairs are done and the gateway itself is booting. */
export const GATEWAY_ACTIVATION_BOOT_STEP = "Gateway startup";

/** The connect error message; it names the phase and how long it has run, never internals. */
export function gatewayActivationConnectMessage(
  startedAtMs: number,
  nowMs: number,
  step?: string,
): string {
  const seconds = Math.max(0, Math.round((nowMs - startedAtMs) / 1000));
  const phase =
    step === GATEWAY_ACTIVATION_BOOT_STEP
      ? "startup repairs are done and the gateway is loading"
      : "startup repairs are running";
  return `gateway starting: ${phase} (${seconds}s so far); retry shortly`;
}

function rawFrameText(raw: RawData): string {
  if (Array.isArray(raw)) {
    return Buffer.concat(raw).toString("utf8");
  }
  if (Buffer.isBuffer(raw)) {
    return raw.toString("utf8");
  }
  return Buffer.from(raw).toString("utf8");
}

function isLocalDirect(req: IncomingMessage): boolean {
  return isLoopbackAddress(req.socket.remoteAddress) && !req.headers["x-forwarded-for"];
}

/**
 * Binds the gateway's own port and answers every caller with the gateway's startup contract:
 * probes get 503 with status "starting", and a WebSocket connect gets the retryable
 * startup-unavailable error clients already retry on. Returns undefined, and binds nothing,
 * whenever the gateway's listener cannot be reproduced exactly, so activation never depends on it.
 */
export async function startGatewayActivationStatus(
  params: GatewayActivationStatusOptions,
): Promise<GatewayActivationStatus | undefined> {
  const log = params.log ?? (() => {});
  const now = params.now ?? Date.now;
  const port = resolveActivationPort(params);
  if (port === undefined) {
    log("activation status: skipped; the gateway port could not be resolved");
    return undefined;
  }
  const tailscaleMode = params.cfg.gateway?.tailscale?.mode || "off";
  const bindOption = readOptionValue(params.commandOptions, "--bind");
  const bindMode = (bindOption ??
    params.cfg.gateway?.bind ??
    defaultGatewayBindMode(tailscaleMode)) as Parameters<typeof resolveGatewayBindHost>[0];
  const bindHost = await resolveGatewayBindHost(bindMode, params.cfg.gateway?.customBindHost);
  if (
    (bindMode === "loopback" && !isLoopbackHost(bindHost)) ||
    (bindMode === "tailnet" && bindHost === "0.0.0.0")
  ) {
    log(`activation status: skipped; bind ${bindMode} resolved to ${bindHost}`);
    return undefined;
  }
  const tls = await loadGatewayTlsServerRuntime(
    params.cfg.gateway?.tls ? { ...params.cfg.gateway.tls, autoGenerate: false } : undefined,
  );
  if (tls.required && !tls.tlsOptions) {
    log(`activation status: skipped; ${tls.error ?? "gateway TLS material is not available yet"}`);
    return undefined;
  }
  const startedAtMs = now();
  const pendingReason = params.pendingReason ?? GATEWAY_ACTIVATION_PENDING_REASON;
  const readProgress = (): GatewayActivationProgress =>
    params.progressFile
      ? readGatewayActivationProgress(params.progressFile)
      : (params.progress?.() ?? {});
  const answer = (req: IncomingMessage, res: ServerResponse) => {
    const pathname = new URL(req.url ?? "/", "http://activation.invalid").pathname;
    const probe = classifyGatewayProbePath(pathname);
    res.statusCode = 503;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Retry-After", String(ACTIVATION_RETRY_AFTER_SECONDS));
    if (probe === "outside" && (req.headers.accept ?? "").includes("text/html")) {
      // A browser opening the Control UI sees why it cannot load yet, and retries on its own.
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Length", String(Buffer.byteLength(GATEWAY_ACTIVATION_PAGE)));
      res.end(req.method === "HEAD" ? undefined : GATEWAY_ACTIVATION_PAGE);
      return;
    }
    const body = JSON.stringify(
      gatewayActivationProbeBody({
        startedAtMs,
        nowMs: now(),
        progress: readProgress(),
        includeDetails: probe !== "outside" && probe !== "namespace" && isLocalDirect(req),
        pendingReason,
      }),
    );
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Length", String(Buffer.byteLength(body)));
    res.end(req.method === "HEAD" ? undefined : body);
  };
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  const sockets = new Set<WebSocket>();
  wss.on("connection", (socket: WebSocket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.terminate());
    const idle = setTimeout(
      () => socket.close(GATEWAY_STARTUP_CLOSE_CODE, GATEWAY_STARTUP_CLOSE_REASON),
      10_000,
    );
    idle.unref();
    socket.on("close", () => clearTimeout(idle));
    socket.send(
      JSON.stringify({
        type: "event",
        event: "connect.challenge",
        payload: { nonce: randomUUID(), ts: now() },
      }),
    );
    socket.on("message", (raw) => {
      let frame: { type?: unknown; id?: unknown; method?: unknown } | undefined;
      try {
        frame = JSON.parse(rawFrameText(raw)) as typeof frame;
      } catch {
        frame = undefined;
      }
      if (frame?.type === "req" && typeof frame.id === "string") {
        socket.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: false,
            error: errorShape(
              ErrorCodes.UNAVAILABLE,
              gatewayActivationConnectMessage(startedAtMs, now(), readProgress().step),
              {
                retryable: true,
                retryAfterMs: ACTIVATION_RETRY_AFTER_MS,
                details: {
                  ...gatewayStartupUnavailableDetails(),
                  phase: pendingReason,
                },
              },
            ),
          }),
        );
      }
      socket.close(GATEWAY_STARTUP_CLOSE_CODE, GATEWAY_STARTUP_CLOSE_REASON);
    });
  });
  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  };
  const servers: Server[] = [];
  const closeAll = async () => {
    for (const socket of sockets) {
      socket.terminate();
    }
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      ),
    );
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
  };
  const hosts = await resolveGatewayListenHosts(bindHost);
  try {
    for (const host of hosts) {
      const server = tls.tlsOptions
        ? createHttpsServer(tls.tlsOptions, answer)
        : createHttpServer(answer);
      server.on("upgrade", upgrade);
      server.on("clientError", (_error, socket) => socket.destroy());
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host, port, exclusive: true }, () => {
          server.off("error", reject);
          resolve();
        });
      });
      // A late socket error must not end the listener while activation still relies on it.
      server.on("error", () => {});
      servers.push(server);
    }
  } catch (error) {
    await closeAll();
    log(`activation status: skipped; ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  log(
    `activation status: answering "starting" on ${hosts.join(", ")} port ${port} while repairs run`,
  );
  let closing: Promise<void> | undefined;
  return {
    hosts,
    port,
    close: () => (closing ??= closeAll()),
  };
}
