// Child for inherited-listener.process.test.ts: a gateway handed its listening socket by a
// supervisor. It takes state ownership first, as gateway startup does, then serves descriptor
// 3 for its configured bind host and replaces its server on request, as an in-process restart
// does. A hold passed as JSON in the first argument replaces the default one, so a test can
// reach its limits quickly.
import { createServer, type Server } from "node:http";
import { acquireGatewayLock } from "../../infra/gateway-lock.js";
import { sleep } from "../../utils.js";
import { listenGatewayHttpServer } from "./http-listen.js";
import {
  attachInheritedGatewayListener,
  type InheritedListenerHold,
  resolveInheritedGatewayListenFd,
  waitForInheritedGatewayConnections,
} from "./inherited-listener.js";

type ParentMessage = { kind: "restart"; gapMs: number };

const send = (message: Record<string, unknown>) => process.send?.(message);
const port = Number(process.env.OPENCLAW_GATEWAY_PORT);
const name = process.env.OPENCLAW_TEST_LISTENER_NAME ?? "child";
const bindHost = process.env.OPENCLAW_TEST_LISTENER_BIND_HOST ?? "127.0.0.1";
const hold = process.argv[2] ? (JSON.parse(process.argv[2]) as InheritedListenerHold) : undefined;
let generation = 0;
let server: Server | undefined;

async function serve(): Promise<void> {
  generation += 1;
  const current = generation;
  const next = createServer((_req, res) => res.end(`${name}:${current}`));
  const inheritedListenFd = resolveInheritedGatewayListenFd();
  if (hold && inheritedListenFd !== undefined) {
    await attachInheritedGatewayListener({
      httpServer: next,
      fd: inheritedListenFd,
      host: bindHost,
      port,
      hold,
    });
  } else {
    await listenGatewayHttpServer({
      httpServer: next,
      bindHost,
      port,
      inheritedListenFd,
    });
  }
  server = next;
  send({ kind: "serving", generation: current });
}

async function restart(gapMs: number): Promise<void> {
  const previous = server;
  server = undefined;
  if (previous) {
    await new Promise<void>((resolve) => {
      previous.close(() => resolve());
    });
    await waitForInheritedGatewayConnections(previous);
  }
  send({ kind: "gap" });
  await sleep(gapMs);
  await serve();
}

process.on("message", (message: ParentMessage) => {
  if (message.kind === "restart") {
    void restart(message.gapMs).catch((error: unknown) =>
      send({ kind: "failed", message: String(error) }),
    );
  }
});

void (async () => {
  try {
    await acquireGatewayLock({ allowInTests: true, timeoutMs: 0, port });
  } catch (error) {
    send({ kind: "refused", message: String(error) });
    return;
  }
  try {
    await serve();
  } catch (error) {
    send({ kind: "failed", message: String(error) });
  }
})();
