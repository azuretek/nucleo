import { beforeEach, expect, test, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";

const mocks = vi.hoisted(() => ({
  agent: vi.fn(),
  prepareGatewayRequestHandler: vi.fn(),
  prewarmGatewaySessionHistory: vi.fn(),
}));

vi.mock("./server-methods/core-handlers.js", () => ({
  coreGatewayHandlers: { agent: mocks.agent },
}));
vi.mock("./server-methods/lazy-core-handlers.js", () => ({
  prepareGatewayRequestHandler: mocks.prepareGatewayRequestHandler,
}));
vi.mock("./server-history-prewarm.js", () => ({
  prewarmGatewaySessionHistory: mocks.prewarmGatewaySessionHistory,
}));

const { prewarmGatewayFirstRequestForTest } =
  await import("./test-helpers.first-request-prewarm.js");

const config: OpenClawConfig = { session: { store: "/tmp/gateway-test/sessions.json" } };

beforeEach(() => {
  mocks.prepareGatewayRequestHandler.mockReset().mockResolvedValue(mocks.agent);
  mocks.prewarmGatewaySessionHistory.mockReset().mockResolvedValue(undefined);
});

test("readies the agent handler and the configured session readers", async () => {
  await prewarmGatewayFirstRequestForTest(config);

  expect(mocks.prepareGatewayRequestHandler).toHaveBeenCalledWith(mocks.agent);
  expect(mocks.prewarmGatewaySessionHistory).toHaveBeenCalledWith(config);
});

test("settles only after the session readers are warm", async () => {
  let finishPrewarm: () => void = () => {};
  mocks.prewarmGatewaySessionHistory.mockReturnValue(
    new Promise<void>((resolve) => {
      finishPrewarm = resolve;
    }),
  );
  let settled = false;
  const prewarm = prewarmGatewayFirstRequestForTest(config).then(() => {
    settled = true;
  });

  await vi.waitFor(() => expect(mocks.prewarmGatewaySessionHistory).toHaveBeenCalled());
  await Promise.resolve();
  expect(settled).toBe(false);
  finishPrewarm();
  await prewarm;
  expect(settled).toBe(true);
});

test("fails setup when the agent handler cannot load", async () => {
  mocks.prepareGatewayRequestHandler.mockRejectedValue(
    new Error("lazy gateway handler not found: agent"),
  );

  await expect(prewarmGatewayFirstRequestForTest(config)).rejects.toThrow(
    "lazy gateway handler not found: agent",
  );
});
