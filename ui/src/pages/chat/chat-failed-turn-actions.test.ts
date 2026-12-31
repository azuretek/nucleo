import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatHost } from "./chat-send-contract.ts";
import type { ChatHistoryHost } from "./chat-state-contract.ts";

const sent = vi.hoisted(() => [] as unknown[]);

// mock-isolation: The action's contract is the chat.send request it makes, not its delivery.
vi.mock("./chat-send-request.ts", () => ({
  requestChatSend: vi.fn(async (_state: unknown, params: unknown) => {
    sent.push(params);
    return { runId: "x", status: "started" };
  }),
}));
// mock-isolation: A history reload after the answer is a separate owner's read.
vi.mock("./chat-history.ts", () => ({ loadChatHistory: vi.fn(async () => undefined) }));

const { resolveFailedChatTurn } = await import("./chat-failed-turn-actions.ts");
const { createChatPaneRunRecoveryActions } = await import("./chat-pane-run-recovery.ts");

function stateWith(request: (method: string, params: unknown) => Promise<unknown>) {
  // SAFETY: The action reads only the client, the connection flag, the session and error state.
  return {
    client: { request },
    connected: true,
    sessionKey: "agent:main:main",
    chatError: null,
    lastError: null,
  } as unknown as ChatHost & ChatHistoryHost;
}

beforeEach(() => {
  sent.length = 0;
});

describe("retrying a failed turn from the Control UI", () => {
  it("resends the saved text under the key the Gateway gave it", async () => {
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
    expect(sent).toEqual([
      { message: "Do it", runId: "run-1:retry", sessionKey: "agent:main:main" },
    ]);
  });

  it("sends nothing when the turn was cancelled, and shows a refusal", async () => {
    const cancelled = vi.fn(async (_method: string, _params: unknown) => ({ status: "cancelled" }));
    await resolveFailedChatTurn(stateWith(cancelled), "run-1", "cancel");
    expect(sent).toEqual([]);
    const refused = stateWith(async () => {
      throw new Error("This message was already cancelled.");
    });
    await resolveFailedChatTurn(refused, "run-1", "retry");
    expect(sent).toEqual([]);
    expect(refused.chatError).toContain("already cancelled");
  });

  it("is offered by the pane only while it can send in the same session", () => {
    const resolve = vi.fn(async () => undefined);
    const state = {
      sessionKey: "agent:main:main",
      connected: true,
      chatRunId: null,
      chatSending: false,
      handleSendChat: vi.fn(),
      chatRunError: null,
      chatDismissedRunErrorId: null,
      resolveFailedChatTurn: resolve,
    };
    const options = { isCurrent: () => true, latestFailedRunId: () => undefined };
    // SAFETY: The recovery actions read only the fields listed above.
    const host = state as unknown as Parameters<typeof createChatPaneRunRecoveryActions>[0];
    createChatPaneRunRecoveryActions(host, { ...options, canSend: true }).onFailedTurn?.(
      "run-1",
      "cancel",
    );
    expect(resolve).toHaveBeenCalledWith("run-1", "cancel");
    expect(
      createChatPaneRunRecoveryActions(host, { ...options, canSend: false }).onFailedTurn,
    ).toBeUndefined();
  });
});
