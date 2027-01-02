import type { OpenClawConfig } from "../config/types.openclaw.js";

/**
 * Ready what Gateway startup readies before clients send requests: the agent method's lazily
 * loaded run handler, and the transcript and history readers of each configured session store.
 * The minimal test Gateway skips that startup scheduler, so without this the first timed request
 * of a file starts those workers and loads that handler inside its own deadline.
 */
export async function prewarmGatewayFirstRequestForTest(config: OpenClawConfig): Promise<void> {
  const [
    { coreGatewayHandlers },
    { prepareGatewayRequestHandler },
    { prewarmGatewaySessionHistory },
  ] = await Promise.all([
    import("./server-methods/core-handlers.js"),
    import("./server-methods/lazy-core-handlers.js"),
    import("./server-history-prewarm.js"),
  ]);
  const agent = coreGatewayHandlers.agent;
  if (!agent) {
    throw new Error("Gateway core handler not found: agent");
  }
  await Promise.all([prepareGatewayRequestHandler(agent), prewarmGatewaySessionHistory(config)]);
}
