import { describe, expect, it } from "vitest";
import { chatHistoryRequests, setChatHistoryLoad } from "./chat-history-state.ts";
import type { ChatState } from "./chat-state-contract.ts";
import { resolveChatSyncStatus } from "./chat-sync-status.ts";

const sessionKey = "agent:main:sync";
const request = { sessionKey, requestAgentId: undefined };

function owner() {
  return { requestUpdate: () => {} } as unknown as ChatState;
}

function status(state: ChatState, transcriptEmpty = false, connected = true) {
  return resolveChatSyncStatus({ owner: state, sessionKey, connected, transcriptEmpty });
}

describe("chat sync status", () => {
  it("is idle with no read, after a committed read, and for another chat's read", () => {
    const state = owner();
    expect(status(state)).toEqual({ kind: "idle" });
    setChatHistoryLoad(state, {
      phase: "pending-connection",
      ...request,
      sessionKey: "other",
      startup: true,
    });
    expect(status(state)).toEqual({ kind: "idle" });
  });

  it("catches up during a startup read with messages on screen, and loads without them", () => {
    const state = owner();
    setChatHistoryLoad(state, {
      phase: "in-flight",
      ...request,
      startup: true,
      client: {} as never,
      connectionEpoch: 1,
      key: "k",
      sessions: {} as never,
      promise: Promise.resolve(undefined),
    });
    expect(status(state)).toEqual({ kind: "catching-up", connected: true });
    expect(status(state, true)).toEqual({ kind: "loading" });
  });

  it("does not flash for a refresh read that is not a startup read", () => {
    const state = owner();
    setChatHistoryLoad(state, {
      phase: "in-flight",
      ...request,
      startup: false,
      client: {} as never,
      connectionEpoch: 1,
      key: "k",
      sessions: {} as never,
      promise: Promise.resolve(undefined),
    });
    expect(status(state)).toEqual({ kind: "idle" });
  });

  it("waits for the connection while disconnected with messages on screen", () => {
    const state = owner();
    setChatHistoryLoad(state, { phase: "pending-connection", ...request, startup: false });
    expect(status(state, false, false)).toEqual({ kind: "catching-up", connected: false });
  });

  it("is busy with its cause while a busy read is retried, and failed with its reason after", () => {
    const state = owner();
    setChatHistoryLoad(state, {
      phase: "in-flight",
      ...request,
      startup: true,
      client: {} as never,
      connectionEpoch: 1,
      key: "k",
      sessions: {} as never,
      promise: Promise.resolve(undefined),
    });
    chatHistoryRequests(state).historyRetry = { attempt: 1, max: 2, cause: "gateway" };
    expect(status(state)).toEqual({ kind: "busy", attempt: 1, max: 2, cause: "gateway" });
    chatHistoryRequests(state).historyRetry = undefined;
    setChatHistoryLoad(state, {
      phase: "failed",
      ...request,
      startup: true,
      message: "The gateway is busy.",
      retryable: true,
      cause: "gateway",
    });
    expect(status(state)).toEqual({
      kind: "failed",
      message: "The gateway is busy.",
      cause: "gateway",
    });
  });
});
