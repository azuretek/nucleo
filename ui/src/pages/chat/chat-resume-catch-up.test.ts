import { beforeEach, describe, expect, it, vi } from "vitest";

const loadChatHistory = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./chat-history.ts", () => ({ loadChatHistory }));

const { CHAT_RESUME_CATCH_UP_AFTER_MS, createChatResumeCatchUp } =
  await import("./chat-resume-catch-up.ts");
const { setChatHistoryLoad } = await import("./chat-history-state.ts");

function fixture(options: { needsWakeReconnect?: boolean; connected?: boolean } = {}) {
  const doc = { visibilityState: "visible" as DocumentVisibilityState };
  let clock = 0;
  const state = {
    connected: options.connected ?? true,
    client: { needsWakeReconnect: options.needsWakeReconnect ?? false },
    sessionKey: "agent:main:resume",
    requestUpdate: vi.fn(),
  };
  const handler = createChatResumeCatchUp({
    state: () => state as never,
    isPresented: () => true,
    document: doc,
    now: () => clock,
    schedule: (run) => run(),
  });
  return {
    state,
    away(ms: number) {
      doc.visibilityState = "hidden";
      handler();
      clock += ms;
      doc.visibilityState = "visible";
      handler();
    },
  };
}

describe("chat catch-up on page resume", () => {
  beforeEach(() => loadChatHistory.mockClear());

  it("reads what the open chat missed after the page was away", () => {
    const page = fixture();
    page.away(CHAT_RESUME_CATCH_UP_AFTER_MS);
    expect(loadChatHistory).toHaveBeenCalledTimes(1);
    expect(loadChatHistory).toHaveBeenCalledWith(page.state, {
      startup: true,
      deferBranches: true,
    });
  });

  it("leaves a short switch away alone", () => {
    fixture().away(CHAT_RESUME_CATCH_UP_AFTER_MS - 1);
    expect(loadChatHistory).not.toHaveBeenCalled();
  });

  it("leaves a dead socket to the reconnect, which catches up itself", () => {
    fixture({ needsWakeReconnect: true }).away(60_000);
    fixture({ connected: false }).away(60_000);
    expect(loadChatHistory).not.toHaveBeenCalled();
  });

  it("does not stack a second read on one already running", () => {
    const page = fixture();
    setChatHistoryLoad(page.state as never, {
      phase: "pending-connection",
      sessionKey: page.state.sessionKey,
      requestAgentId: undefined,
      startup: true,
    });
    page.away(60_000);
    expect(loadChatHistory).not.toHaveBeenCalled();
  });

  it("retries a read that failed busy before the page went away", () => {
    const page = fixture();
    setChatHistoryLoad(page.state as never, {
      phase: "failed",
      sessionKey: page.state.sessionKey,
      requestAgentId: undefined,
      startup: true,
      message: "The gateway is busy.",
      retryable: true,
      cause: "gateway",
    });
    page.away(60_000);
    expect(loadChatHistory).toHaveBeenCalledTimes(1);
  });
});
