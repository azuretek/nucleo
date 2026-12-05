import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatHistoryHost } from "./chat-state-contract.ts";

const sent = vi.hoisted(() => [] as unknown[]);

vi.mock("./chat-send-request.ts", () => ({
  requestChatSend: vi.fn(async (_state: unknown, params: unknown) => {
    sent.push(params);
    return { runId: "x", status: "started" };
  }),
}));
vi.mock("./chat-history.ts", () => ({ loadChatHistory: vi.fn(async () => undefined) }));

const { resolveFailedChatTurn } = await import("./chat-failed-turn-actions.ts");

function stateWith(request: (method: string, params: unknown) => Promise<unknown>) {
  // SAFETY: The action reads only the client, the connection flag, the session and error state.
  return {
    client: { request },
    connected: true,
    sessionKey: "agent:main:main",
    chatError: null,
    requestUpdate: vi.fn(),
  } as unknown as ChatHistoryHost;
}

beforeEach(() => {
  sent.length = 0;
});

describe("retrying a failed turn from the Control UI", () => {
  it("resends the saved text under the key the gateway gave it", async () => {
    const request = vi.fn(async (_method: string, _params: unknown) => ({
      status: "retry",
      idempotencyKey: "run-1:retry",
      message: "Do it",
    }));
    await resolveFailedChatTurn(stateWith(request), "run-1", "retry");
    expect(request).toHaveBeenCalledWith("chat.failedTurn", {
      sessionKey: "agent:main:main",
      runId: "run-1",
      action: "retry",
    });
    expect(sent).toEqual([{ message: "Do it", runId: "run-1:retry" }]);
  });

  it("sends nothing when the turn was cancelled", async () => {
    const request = vi.fn(async (_method: string, _params: unknown) => ({ status: "cancelled" }));
    await resolveFailedChatTurn(stateWith(request), "run-1", "cancel");
    expect(sent).toEqual([]);
  });
});
