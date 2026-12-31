/* @vitest-environment jsdom */
import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import {
  CHAT_HISTORY_MAX_BUSY_RETRIES,
  classifyChatRequestSlowness,
  type ChatHistoryRetryStatus,
} from "./chat-history-retry.ts";
import {
  getChatHistoryLoadState,
  readChatHistoryRetryStatus,
  setChatHistoryLoad,
  setChatHistoryRetrying,
} from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { CHAT_OUTBOX_RETRY_BUSY_MIN_MS, retryableGatewayDelayMs } from "./chat-outbox-retry.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { renderChatView } from "./chat-view.test-helpers.ts";
import { loadChatHistoryStatusCopy } from "./chat-view.tsx";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

const unavailable = (details?: Record<string, unknown>, retryAfterMs = 250) =>
  new GatewayRequestError({
    code: "UNAVAILABLE",
    message: "The gateway is busy. Please try again.",
    retryable: true,
    retryAfterMs,
    details,
  });
const busy = () => unavailable({ method: "chat.history", reason: "worker_queue" });
const starting = () => unavailable({ reason: "startup-sidecars" }, 500);
const timeout = () =>
  new GatewayProtocolRequestTimeoutError({
    method: "chat.history",
    timeoutMs: 30_000,
    requestSent: true,
  });

/** Records every published retry status, as a rendering owner would observe it. */
function recordRetries(state: object) {
  const statuses: Array<ChatHistoryRetryStatus | null | undefined> = [];
  let value: ChatHistoryRetryStatus | null | undefined;
  Object.defineProperty(state, "chatHistoryRetry", {
    configurable: true,
    get: () => value,
    set: (next: ChatHistoryRetryStatus | null) => {
      value = next;
      statuses.push(next);
    },
  });
  return statuses;
}

// The status copy loads on first use; these render a status synchronously.
beforeAll(loadChatHistoryStatusCopy);

describe("a slow or busy Gateway, as the chat sees it", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("retries a busy history read a few times, visibly, then reports it with its cause", async () => {
    const request = vi.fn().mockRejectedValue(busy());
    const state = makeChatHost({ requestHandlers: { "chat.history": request } });
    const statuses = recordRetries(state);
    const loading = loadChatHistory(state, { deferBranches: true });
    await vi.advanceTimersByTimeAsync(60_000);
    await loading;
    // One read and two retries, not a retry every backoff step for a minute.
    expect(request).toHaveBeenCalledTimes(1 + CHAT_HISTORY_MAX_BUSY_RETRIES);
    expect(statuses).toEqual([
      { cause: "gateway", reason: "overloaded", attempt: 1, max: 2 },
      { cause: "gateway", reason: "overloaded", attempt: 2, max: 2 },
      null,
    ]);
    expect(getChatHistoryLoadState(state)).toMatchObject({
      phase: "failed",
      retryable: true,
      slowness: { cause: "gateway", reason: "overloaded" },
    });
    expect(readChatHistoryRetryStatus(state)).toBeUndefined();
  });

  it("keeps waiting for a Gateway that is starting, and says so on each retry", async () => {
    const messages = [{ role: "assistant", content: "Loaded" }];
    const request = vi
      .fn()
      .mockRejectedValueOnce(starting())
      .mockRejectedValueOnce(starting())
      .mockRejectedValueOnce(starting())
      .mockResolvedValue({ messages });
    const state = makeChatHost({ requestHandlers: { "chat.history": request } });
    const statuses = recordRetries(state);
    const loading = loadChatHistory(state, { deferBranches: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(readChatHistoryRetryStatus(state)).toEqual({
      cause: "gateway",
      reason: "starting",
      attempt: 1,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await loading;
    expect(request).toHaveBeenCalledTimes(4);
    expect(statuses.at(-2)).toEqual({ cause: "gateway", reason: "starting", attempt: 3 });
    expect(statuses.at(-1)).toBeNull();
    expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "committed" });
    expect(state.chatMessages).toEqual(messages);
  });

  it("says whether the Gateway (and why) or the connection is the slow part", () => {
    const live = { connected: true, needsWakeReconnect: false };
    const dead = { connected: true, needsWakeReconnect: true };
    expect(classifyChatRequestSlowness(busy(), dead)).toEqual({
      cause: "gateway",
      reason: "overloaded",
    });
    expect(classifyChatRequestSlowness(starting(), null)).toEqual({
      cause: "gateway",
      reason: "starting",
    });
    expect(classifyChatRequestSlowness(unavailable({ reason: "gateway-restarting" }))).toEqual({
      cause: "gateway",
      reason: "restarting",
    });
    expect(classifyChatRequestSlowness(unavailable({ reason: "gateway-suspending" }))).toEqual({
      cause: "gateway",
      reason: "suspending",
    });
    expect(
      classifyChatRequestSlowness(unavailable({ code: "agent-database-inspection-pending" })),
    ).toEqual({ cause: "gateway", reason: "agentStarting" });
    // No answer while the socket still hears the Gateway: the Gateway is slow.
    expect(classifyChatRequestSlowness(timeout(), live)).toEqual({
      cause: "gateway",
      reason: "noAnswer",
    });
    // No answer and a silent socket: the connection is slow or gone.
    expect(classifyChatRequestSlowness(timeout(), dead)).toEqual({ cause: "network" });
    expect(classifyChatRequestSlowness(timeout(), { ...live, connected: false })).toEqual({
      cause: "network",
    });
    expect(classifyChatRequestSlowness(new Error("socket closed"), null)).toEqual({
      cause: "network",
    });
  });

  it("backs background sends off a Gateway that said why it is busy", () => {
    expect(retryableGatewayDelayMs(busy())).toBe(CHAT_OUTBOX_RETRY_BUSY_MIN_MS);
    expect(retryableGatewayDelayMs(unavailable())).toBe(250);
    // A Gateway that is starting keeps its own hint.
    expect(retryableGatewayDelayMs(starting())).toBe(500);
  });
});

describe("the slow-read status in the chat view", () => {
  beforeEach(installTranscriptDomMocks);
  afterEach(() => {
    resetChatViewState();
    resetTranscriptTestDom();
  });

  const cached = [{ role: "assistant", content: "Cached conversation" }];

  it("shows a busy retry with its cause above the cached transcript", () => {
    const state = makeChatHost({ chatMessages: cached });
    // The retry belongs to the read in flight; the sync status shows it only then.
    const read = Promise.resolve(undefined);
    setChatHistoryLoad(state, {
      phase: "in-flight",
      sessionKey: state.sessionKey,
      requestAgentId: undefined,
      startup: true,
      client: state.client!,
      connectionEpoch: state.connectionEpoch,
      key: "history",
      sessions: (state as typeof state & { sessions: never }).sessions,
      request: read,
      promise: read,
    });
    setChatHistoryRetrying(state, "history", true, {
      cause: "gateway",
      reason: "overloaded",
      attempt: 1,
      max: 2,
    });
    const container = renderChatView({
      historyState: state,
      sessionKey: state.sessionKey,
      messages: cached,
    });
    const notice = container.querySelector('[role="status"][data-chat-slow="gateway"]');
    expect(notice?.textContent).toContain("The Gateway is busy: too much other work.");
    expect(notice?.textContent).toContain("Retrying (1 of 2)");
    expect(container.querySelector(".chat-thread")).not.toBeNull();
  });

  it("says the connection is slow on a failed read, and Cancel keeps the transcript", async () => {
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
    const container = renderChatView({
      historyState: state,
      sessionKey: state.sessionKey,
      messages: cached,
    });
    const failure = container.querySelector(".chat-history-error--inline");
    expect(failure?.querySelector('[data-chat-slow="network"]')?.textContent).toBe(
      "The connection to the Gateway is slow or was lost.",
    );
    const cancel = [...(failure?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent === "Cancel",
    );
    expect(cancel).toBeDefined();
    cancel!.click();
    flush();
    expect(container.querySelector(".chat-history-error--inline")).toBeNull();
    expect(container.querySelector(".chat-thread")).not.toBeNull();
  });

  it("names the Gateway's reason when an empty chat could not load", () => {
    const state = makeChatHost();
    setChatHistoryLoad(state, {
      phase: "failed",
      sessionKey: state.sessionKey,
      requestAgentId: undefined,
      startup: true,
      message: "Sessions are still loading; retry shortly",
      retryable: true,
      slowness: { cause: "gateway", reason: "starting" },
    });
    const container = renderChatView({
      historyState: state,
      sessionKey: state.sessionKey,
      messages: [],
    });
    expect(container.querySelector('h2[data-chat-slow="gateway"]')?.textContent).toBe(
      "The Gateway is busy: starting up. It didn’t load this conversation.",
    );
    expect(
      [...container.querySelectorAll(".chat-history-error button")].map(
        (button) => button.textContent,
      ),
    ).toEqual(expect.arrayContaining(["Cancel"]));
  });
});
