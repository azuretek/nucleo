// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { commitCurrentChatHistorySnapshot } from "./chat-history-snapshot.ts";
import {
  CHAT_HISTORY_PAGE_SIZE,
  CHAT_HISTORY_WINDOW_MAX_MESSAGES,
  countMessagesAfter,
  countMessagesBefore,
  knownChatHistoryTotal,
  olderPaginationForWindow,
  planNewerPageRequest,
  planWindowAfterNewerPage,
  planWindowAfterOlderPage,
  planWindowAtLiveEnd,
  renderedChatHistoryMessages,
  resolveChatHistoryGap,
  splitChatHistoryWindow,
  type ChatHistoryGap,
} from "./chat-history-window.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { applySessionMessagePayload } from "./session-message-apply.ts";
import {
  applyChatCacheSnapshot,
  cacheChatSessionSnapshot,
  readChatSessionSnapshot,
  type ChatMessageCache,
} from "./session-message-cache.ts";

const SESSION_ID = "session-window";
const context = { sessionKey: "main", sessionId: SESSION_ID };

function message(seq: number) {
  return {
    role: seq % 2 ? "user" : "assistant",
    content: [{ type: "text", text: `Transcript entry ${seq}` }],
    timestamp: 1_800_000_000_000 + seq,
    __openclaw: { id: `entry-${seq}`, seq },
  };
}

function range(first: number, last: number) {
  return Array.from({ length: last - first + 1 }, (_, index) => message(first + index));
}

function seqs(messages: readonly unknown[]): number[] {
  return messages.map((entry) => (entry as ReturnType<typeof message>)["__openclaw"].seq);
}

function gap(afterSeq: number, beforeSeq: number): ChatHistoryGap {
  return { ...context, afterSeq, beforeSeq };
}

describe("chat history window bookkeeping", () => {
  it("keeps every message while the window is within three pages", () => {
    const messages = range(1401, 2000);
    const plan = planWindowAfterOlderPage(messages, null, context, 200);
    expect(plan.messages).toBe(messages);
    expect(plan.gap).toBeNull();
  });

  it("drops the newest history beyond two pages when an older page lands, keeping one page at the live end", () => {
    // The startup tail (80) plus three older pages of 200.
    const plan = planWindowAfterOlderPage(range(1321, 2000), null, context, 200);
    expect(plan.messages).toHaveLength(CHAT_HISTORY_WINDOW_MAX_MESSAGES);
    expect(seqs(plan.messages).slice(0, 2)).toEqual([1321, 1322]);
    expect(seqs(plan.messages).at(399)).toBe(1720);
    expect(seqs(plan.messages).at(400)).toBe(1801);
    expect(seqs(plan.messages).at(-1)).toBe(2000);
    expect(plan.gap).toEqual(gap(1720, 1801));
  });

  it("keeps two pages of history above an existing gap and one page at the live end", () => {
    const current = gap(1720, 1801);
    const prepended = [...range(921, 1120), ...range(1121, 1520), ...range(1801, 2010)];
    const plan = planWindowAfterOlderPage(prepended, gap(1520, 1801), context, 200);
    expect(plan.messages).toHaveLength(CHAT_HISTORY_WINDOW_MAX_MESSAGES);
    expect(seqs(plan.messages)[0]).toBe(921);
    expect(plan.gap).toEqual({ ...current, afterSeq: 1320, beforeSeq: 1811 });
    expect(seqs(plan.messages).at(-1)).toBe(2010);
  });

  it("never drops history it could not read back by sequence", () => {
    const unsequenced = range(1321, 2000).map((entry, index) =>
      index === 10 ? { role: "user", content: "imported" } : entry,
    );
    const plan = planWindowAfterOlderPage(unsequenced, null, context, 200);
    expect(plan.messages).toBe(unsequenced);
    expect(plan.gap).toBeNull();
  });

  it("keeps the reader's rows when a gateway answers with more rows than a page", () => {
    // A thousand older rows arrive above a hundred-row startup tail.
    const messages = range(1, 1100);
    const plan = planWindowAfterOlderPage(messages, null, context, 1000);
    expect(plan.messages).toBe(messages);
    const larger = planWindowAfterOlderPage(range(1, 1500), null, context, 1000);
    expect(larger.messages).toHaveLength(1400);
    expect(seqs(larger.messages).at(1199)).toBe(1200);
    expect(seqs(larger.messages).at(1200)).toBe(1301);
    expect(larger.gap).toEqual(gap(1200, 1301));
  });

  it("plans the raw range right after the history, bounded by the live end", () => {
    expect(planNewerPageRequest(gap(400, 1801), 2000)).toEqual({
      offset: 1400,
      limit: CHAT_HISTORY_PAGE_SIZE,
      closesGap: false,
    });
    expect(planNewerPageRequest(gap(1700, 1801), 2000)).toEqual({
      offset: 200,
      limit: 100,
      closesGap: true,
    });
    expect(planNewerPageRequest(gap(1800, 1801), 2000)).toEqual({
      offset: 200,
      limit: 0,
      closesGap: true,
    });
  });

  it("inserts a newer page below the history and drops the oldest page above the reader", () => {
    const current = gap(400, 1801);
    const messages = [...range(1, 400), ...range(1801, 2000)];
    const plan = planWindowAfterNewerPage(messages, current, range(401, 600), false, context);
    expect(plan).not.toBeNull();
    expect(plan!.droppedOlder).toBe(200);
    expect(seqs(plan!.messages)[0]).toBe(201);
    expect(plan!.gap).toEqual(gap(600, 1801));
    expect(plan!.messages).toHaveLength(CHAT_HISTORY_WINDOW_MAX_MESSAGES);
    // Messages outside the gap are never inserted twice.
    const overlapping = planWindowAfterNewerPage(
      messages,
      current,
      range(390, 410),
      false,
      context,
    );
    expect(seqs(overlapping!.messages).filter((seq) => seq === 400)).toHaveLength(1);
  });

  it("closes the gap when the newer page reaches the live end, keeping one page above it", () => {
    const current = gap(1600, 1801);
    const messages = [...range(1201, 1600), ...range(1801, 2000)];
    const plan = planWindowAfterNewerPage(messages, current, range(1601, 1800), true, context);
    expect(plan!.gap).toBeNull();
    expect(plan!.messages).toHaveLength(CHAT_HISTORY_WINDOW_MAX_MESSAGES);
    expect(seqs(plan!.messages)).toEqual(range(1401, 2000).map((entry) => entry["__openclaw"].seq));
    // A live message that arrived meanwhile stays with the live end.
    const withLive = planWindowAfterNewerPage(
      [...messages, message(2001)],
      current,
      range(1601, 1800),
      true,
      context,
    );
    expect(withLive!.messages).toHaveLength(CHAT_HISTORY_WINDOW_MAX_MESSAGES + 1);
    expect(seqs(withLive!.messages).at(-1)).toBe(2001);
  });

  it("follows the window's oldest message with the older-history cursor", () => {
    const messages = range(201, 400);
    expect(olderPaginationForWindow(messages, { hasMore: false, totalMessages: 2000 })).toEqual({
      hasMore: true,
      nextOffset: 1800,
      totalMessages: 2000,
    });
    // A live message newer than the last read moves the total with it.
    expect(knownChatHistoryTotal([...messages, message(2005)], { hasMore: false })).toBe(2005);
    expect(olderPaginationForWindow(range(1, 10), { hasMore: true, nextOffset: 5 })).toEqual({
      hasMore: false,
      totalMessages: 10,
    });
  });

  it("finds the live end and forgets a gap the messages no longer show", () => {
    const messages = [...range(1, 400), ...range(1801, 2000)];
    expect(splitChatHistoryWindow(messages, gap(400, 1801))).toBe(400);
    expect(splitChatHistoryWindow(range(1, 600), gap(400, 1801))).toBeNull();
    const host = {
      sessionKey: "main",
      currentSessionId: SESSION_ID,
      chatMessages: messages,
      chatHistoryGap: gap(400, 1801) as ChatHistoryGap | null,
    };
    expect(resolveChatHistoryGap(host)?.liveStart).toBe(400);
    expect(renderedChatHistoryMessages(host)).toHaveLength(400);
    expect(renderedChatHistoryMessages(host)).toBe(renderedChatHistoryMessages(host));
    expect(planWindowAtLiveEnd(messages, gap(400, 1801))).toHaveLength(200);
    host.currentSessionId = "another-session";
    expect(resolveChatHistoryGap(host)).toBeNull();
    expect(host.chatHistoryGap).toBeNull();
    expect(renderedChatHistoryMessages(host)).toBe(messages);
  });

  it("counts the drawn messages on each side of the viewport", () => {
    const drawn = range(201, 600);
    expect(countMessagesBefore(drawn, 230)).toBe(29);
    expect(countMessagesAfter(drawn, 560)).toBe(40);
  });
});

describe("chat history window with the live end", () => {
  function windowedHost(handler: (params?: unknown) => unknown) {
    const state = makeChatHost({
      requestHandlers: { "chat.history": handler },
      sessionKey: "main",
      connectionEpoch: 1,
    });
    const cache: ChatMessageCache = new Map();
    state.chatMessagesBySession = cache;
    const live = range(1801, 2000);
    const snapshot = {
      deltaCursor: "cursor-1",
      displayedLeafEntryId: state.chatDisplayedLeafEntryId,
      messages: live,
      pagination: { hasMore: true, nextOffset: 200, totalMessages: 2000 } as const,
      sessionId: SESSION_ID,
    };
    applyChatCacheSnapshot(state, snapshot);
    cacheChatSessionSnapshot(cache, state, { sessionKey: state.sessionKey }, snapshot);
    // The reader scrolled up to the first two pages.
    applyChatCacheSnapshot(state, {
      ...snapshot,
      messages: [...range(1, 400), ...live],
      pagination: { hasMore: false, totalMessages: 2000 },
    });
    state.chatHistoryGap = gap(400, 1801);
    return { state, cache };
  }

  it("keeps live messages that arrive while the reader is in history, draws them only at the live end, and saves only the live end", async () => {
    const handler = vi.fn(async (_params?: unknown): Promise<unknown> => ({
      kind: "delta",
      messages: [
        { sessionKey: "main", message: message(2002), messageId: "entry-2002", messageSeq: 2002 },
      ],
      deltaCursor: "cursor-3",
      sessionInfo: { key: "main", kind: "direct", sessionId: SESSION_ID, updatedAt: 3 },
    }));
    const { state, cache } = windowedHost(handler);
    applySessionMessagePayload(
      state,
      { sessionKey: "main", message: message(2001), messageId: "entry-2001", messageSeq: 2001 },
      false,
      { kind: "live", activeRunId: null },
    );
    expect(seqs(state.chatMessages).at(-1)).toBe(2001);
    expect(resolveChatHistoryGap(state)?.gap).toEqual(gap(400, 1801));
    expect(seqs(renderedChatHistoryMessages(state)).at(-1)).toBe(400);

    commitCurrentChatHistorySnapshot(state);
    const saved = readChatSessionSnapshot(cache, state, { sessionKey: "main" });
    expect(seqs(saved!.messages)[0]).toBe(1801);
    expect(seqs(saved!.messages).at(-1)).toBe(2001);
    expect(saved!.pagination).toEqual({ hasMore: true, nextOffset: 201, totalMessages: 2001 });

    // A reconnect catches up through the delta cursor onto the live end.
    await loadChatHistory(state);
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ cursor: "cursor-1" }));
    expect(seqs(state.chatMessages).at(-1)).toBe(2002);
    expect(resolveChatHistoryGap(state)?.liveStart).toBe(400);
    const caughtUp = readChatSessionSnapshot(cache, state, { sessionKey: "main" });
    expect(caughtUp?.deltaCursor).toBe("cursor-3");
    expect(seqs(caughtUp!.messages)).toEqual(
      range(1801, 2002).map((entry) => entry["__openclaw"].seq),
    );
  });

  it("forgets the gap when a full read replaces the window", async () => {
    const handler = vi.fn(async (_params?: unknown): Promise<unknown> => ({
      messages: range(1, 30),
      hasMore: false,
      totalMessages: 30,
      sessionId: "replacement-session",
      sessionInfo: { key: "main", kind: "direct", sessionId: "replacement-session", updatedAt: 4 },
    }));
    const { state } = windowedHost(handler);
    delete state.chatHistoryCursor;
    state.chatMessagesBySession = undefined;
    await loadChatHistory(state);
    expect(state.chatHistoryGap).toBeNull();
    expect(renderedChatHistoryMessages(state)).toBe(state.chatMessages);
    expect(seqs(state.chatMessages)).toEqual(range(1, 30).map((entry) => entry["__openclaw"].seq));
  });
});
