/* @vitest-environment jsdom */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setChatHistoryLoad, setChatHistoryRetrying } from "./chat-history-state.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import type { ChatState } from "./chat-state-contract.ts";
import { resolveChatSyncStatus } from "./chat-sync-status.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { renderChatView } from "./chat-view.test-helpers.ts";
import { loadChatHistoryStatusCopy } from "./chat-view.tsx";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

const cached = [{ role: "assistant", content: "Cached conversation" }];

function inFlight(state: ChatState, startup: boolean) {
  const promise = Promise.resolve(undefined);
  setChatHistoryLoad(state, {
    phase: "in-flight",
    sessionKey: state.sessionKey,
    requestAgentId: undefined,
    startup,
    client: state.client!,
    connectionEpoch: state.connectionEpoch,
    key: "history",
    sessions: (state as ChatState & { sessions: never }).sessions,
    request: promise,
    promise,
  });
}

function status(state: ChatState, transcriptEmpty = false) {
  return resolveChatSyncStatus({ state, sessionKey: state.sessionKey, transcriptEmpty });
}

// The status copy loads on first use; these render a status synchronously.
beforeAll(loadChatHistoryStatusCopy);

describe("chat sync status", () => {
  it("is idle with no read, after a committed read, and for another chat's read", () => {
    const state = makeChatHost({ chatMessages: cached });
    expect(status(state)).toEqual({ kind: "idle" });
    setChatHistoryLoad(state, {
      phase: "pending-connection",
      sessionKey: "agent:main:other",
      requestAgentId: undefined,
      startup: true,
    });
    expect(status(state)).toEqual({ kind: "idle" });
  });

  it("catches up during a startup read with messages on screen, and loads without them", () => {
    const state = makeChatHost({ chatMessages: cached });
    inFlight(state, true);
    expect(status(state)).toEqual({ kind: "catching-up", connected: true });
    expect(status(state, true)).toEqual({ kind: "loading" });
  });

  it("does not flash for a refresh read that is not a startup read", () => {
    const state = makeChatHost({ chatMessages: cached });
    inFlight(state, false);
    expect(status(state)).toEqual({ kind: "idle" });
  });

  it("catches up while a read waits for the connection or for the page to return", () => {
    const state = makeChatHost({ chatMessages: cached });
    const request = { sessionKey: state.sessionKey, requestAgentId: undefined, startup: false };
    setChatHistoryLoad(state, { phase: "pending-presentation", ...request });
    expect(status(state)).toEqual({ kind: "catching-up", connected: true });
    state.connected = false;
    setChatHistoryLoad(state, { phase: "pending-connection", ...request });
    expect(status(state)).toEqual({ kind: "catching-up", connected: false });
  });

  it("is busy with its cause while a slow read is retried, and failed with its cause after", () => {
    const state = makeChatHost({ chatMessages: cached });
    inFlight(state, true);
    setChatHistoryRetrying(state, "history", true, {
      cause: "gateway",
      reason: "overloaded",
      attempt: 1,
      max: 2,
    });
    expect(status(state)).toEqual({
      kind: "busy",
      cause: "gateway",
      reason: "overloaded",
      attempt: 1,
      max: 2,
    });
    setChatHistoryRetrying(state, "history", false);
    setChatHistoryLoad(state, {
      phase: "failed",
      sessionKey: state.sessionKey,
      requestAgentId: undefined,
      startup: true,
      message: "The gateway is busy.",
      retryable: true,
      slowness: { cause: "gateway", reason: "overloaded" },
    });
    expect(status(state)).toEqual({
      kind: "failed",
      message: "The gateway is busy.",
      slowness: { cause: "gateway", reason: "overloaded" },
    });
  });
});

describe("the sync line in the chat view", () => {
  beforeEach(installTranscriptDomMocks);
  afterEach(() => {
    resetChatViewState();
    resetTranscriptTestDom();
  });

  const render = (state: ChatState, messages: unknown[] = cached) =>
    renderChatView({ historyState: state, sessionKey: state.sessionKey, messages });
  const sync = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-chat-sync]")].map((element) => [
      element.getAttribute("data-chat-sync"),
      (element.textContent ?? "").replace(/\s+/g, " ").trim(),
    ]);

  it("says the chat is catching up above its cached messages", () => {
    const state = makeChatHost({ chatMessages: cached });
    inFlight(state, true);
    const container = render(state);
    expect(sync(container)).toEqual([["catching-up", "Catching up on new messages…"]]);
    expect(container.querySelector(".chat-thread")).not.toBeNull();
  });

  it("says it is waiting for the connection while disconnected", () => {
    const state = makeChatHost({ chatMessages: cached });
    state.connected = false;
    setChatHistoryLoad(state, {
      phase: "pending-connection",
      sessionKey: state.sessionKey,
      requestAgentId: undefined,
      startup: true,
    });
    expect(sync(render(state))).toEqual([
      ["catching-up", "Waiting for the connection to catch up…"],
    ]);
  });

  it("says the Gateway is busy, with its reason, instead of catching up", () => {
    const state = makeChatHost({ chatMessages: cached });
    inFlight(state, true);
    setChatHistoryRetrying(state, "history", true, {
      cause: "gateway",
      reason: "starting",
      attempt: 2,
    });
    expect(sync(render(state))).toEqual([
      ["busy", "The Gateway is busy: starting up. Retrying (attempt 2)…"],
    ]);
  });

  it("marks a failed read and shows nothing once idle", () => {
    const state = makeChatHost({ chatMessages: cached });
    setChatHistoryLoad(state, {
      phase: "failed",
      sessionKey: state.sessionKey,
      requestAgentId: undefined,
      startup: true,
      message: "The request didn’t finish in time. Try again.",
      retryable: true,
      slowness: { cause: "network" },
    });
    expect(sync(render(state)).map(([kind]) => kind)).toEqual(["failed"]);
    resetChatViewState();
    resetTranscriptTestDom();
    installTranscriptDomMocks();
    expect(sync(render(makeChatHost({ chatMessages: cached })))).toEqual([]);
  });
});
