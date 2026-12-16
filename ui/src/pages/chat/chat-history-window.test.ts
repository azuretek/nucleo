// @vitest-environment node
import { describe, expect, it } from "vitest";
import { CHAT_HISTORY_PAGE_LIMIT } from "./chat-history-pagination.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import {
  CHAT_HISTORY_WINDOW_PAGES,
  chatHistoryNewerCursor,
  chatHistorySnapshotView,
  isChatHistoryDetached,
  planWindowAfterNewerPage,
  planWindowAfterOlderPage,
  publishChatHistoryWindowPlan,
  releaseChatHistoryWindow,
  renderedChatHistoryMessages,
  resolveChatHistoryWindow,
} from "./chat-history-window.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { publishChatSessionProjectionMessages } from "./history-merge.ts";

const PAGE = 4;

function message(seq: number) {
  return {
    role: seq % 2 ? "user" : "assistant",
    content: [{ type: "text", text: `message ${seq}` }],
    __openclaw: { id: `m${seq}`, seq },
  };
}

/** Rows first..last, oldest first. */
function rows(first: number, last: number) {
  return Array.from({ length: last - first + 1 }, (_, index) => message(first + index));
}

function seqs(messages: readonly unknown[]): number[] {
  return messages.map((entry) => (entry as ReturnType<typeof message>)["__openclaw"].seq);
}

const cursor = (direction: "older" | "newer", seq: number) => `${direction}:${seq}`;

/** A pane showing the live end (21..24) of a 24-message transcript. */
function createLiveEnd() {
  const state = makeChatHost({ sessionKey: "main" });
  state.currentSessionId = "session-window";
  publishChatSessionProjectionMessages(state, rows(21, 24));
  state.chatHistoryPagination = {
    hasMore: true,
    olderCursor: cursor("older", 21),
    totalMessages: 24,
  };
  return state;
}

type State = ReturnType<typeof createLiveEnd>;

/** Prepend the page first..last the way an admitted older response does. */
function prependOlderPage(state: State, first: number, last: number) {
  const page = rows(first, last);
  const readCursor = state.chatHistoryPagination.hasMore
    ? state.chatHistoryPagination.olderCursor
    : undefined;
  publishChatSessionProjectionMessages(state, [...page, ...state.chatMessages]);
  state.chatHistoryPagination =
    first > 1
      ? { hasMore: true, olderCursor: cursor("older", first), totalMessages: 24 }
      : { hasMore: false, totalMessages: 24 };
  const plan = planWindowAfterOlderPage(state, {
    added: page,
    readCursor,
    olderCursor: first > 1 ? cursor("older", first) : undefined,
    newerCursor: cursor("newer", last),
  });
  if (plan) {
    publishChatHistoryWindowPlan(state, plan);
  }
}

function applyNewerPage(state: State, first: number, last: number, newer: boolean) {
  const requested = chatHistoryNewerCursor(state);
  expect(requested).not.toBeNull();
  const plan = planWindowAfterNewerPage(state, requested!, {
    messages: rows(first, last),
    olderCursor: cursor("older", first),
    ...(newer ? { newerCursor: cursor("newer", last) } : {}),
  });
  expect(plan).not.toBeNull();
  publishChatHistoryWindowPlan(state, plan!);
}

describe("chat history window", () => {
  it("reads history in pages and keeps three of them", () => {
    expect(CHAT_HISTORY_PAGE_LIMIT).toBe(200);
    expect(CHAT_HISTORY_WINDOW_PAGES).toBe(3);
  });

  it("keeps two history pages and the live end before dropping anything", () => {
    const state = createLiveEnd();
    prependOlderPage(state, 17, 20);
    prependOlderPage(state, 13, 16);

    expect(seqs(state.chatMessages)).toEqual([...seqs(rows(13, 24))]);
    expect(isChatHistoryDetached(state)).toBe(false);
    expect(renderedChatHistoryMessages(state)).toBe(state.chatMessages);
    expect(resolveChatHistoryWindow(state)?.window.pages).toHaveLength(2);
  });

  it("drops the newest history beyond two pages while the live end stays", () => {
    const state = createLiveEnd();
    prependOlderPage(state, 17, 20);
    prependOlderPage(state, 13, 16);
    prependOlderPage(state, 9, 12);

    // The reader is at the top of 13..16; 17..20 leaves memory.
    expect(seqs(state.chatMessages)).toEqual([...seqs(rows(9, 16)), ...seqs(rows(21, 24))]);
    expect(state.chatMessages).toHaveLength(PAGE * CHAT_HISTORY_WINDOW_PAGES);
    expect(isChatHistoryDetached(state)).toBe(true);
    expect(chatHistoryNewerCursor(state)).toBe(cursor("newer", 16));
    // The transcript draws only the history the reader is in.
    const rendered = renderedChatHistoryMessages(state);
    expect(seqs(rendered)).toEqual(seqs(rows(9, 16)));
    // One window keeps one drawn array for the virtualizer's caches.
    expect(renderedChatHistoryMessages(state)).toBe(rendered);
    // The older cursor still follows the history top.
    expect(state.chatHistoryPagination).toMatchObject({ olderCursor: cursor("older", 9) });
  });

  it("saves only the live end, with the cursor that reads above it", () => {
    const state = createLiveEnd();
    for (const first of [17, 13, 9]) {
      prependOlderPage(state, first, first + 3);
    }

    const saved = chatHistorySnapshotView(state);
    expect(seqs(saved.messages)).toEqual(seqs(rows(21, 24)));
    expect(saved.pagination).toEqual({
      hasMore: true,
      olderCursor: cursor("older", 21),
      totalMessages: 24,
    });
  });

  it("reads the dropped range back on the way down and drops the oldest page", () => {
    const state = createLiveEnd();
    for (const first of [17, 13, 9]) {
      prependOlderPage(state, first, first + 3);
    }

    applyNewerPage(state, 17, 20, true);

    // 9..12 leaves memory above the reader; 17..20 returns below them.
    expect(seqs(state.chatMessages)).toEqual(seqs(rows(13, 24)));
    expect(state.chatHistoryPagination).toEqual({
      hasMore: true,
      olderCursor: cursor("older", 13),
      totalMessages: 24,
    });
    // The page ended before the live end, so its rows still render alone.
    expect(isChatHistoryDetached(state)).toBe(true);
    expect(seqs(renderedChatHistoryMessages(state))).toEqual(seqs(rows(13, 20)));
    expect(chatHistoryNewerCursor(state)).toBe(cursor("newer", 20));
  });

  it("closes the range when a newer page reaches the live end", () => {
    const state = createLiveEnd();
    for (const first of [17, 13, 9]) {
      prependOlderPage(state, first, first + 3);
    }

    // The page overlaps the live end: its overlapping rows stay the live end's.
    applyNewerPage(state, 17, 22, true);

    expect(seqs(state.chatMessages)).toEqual(seqs(rows(13, 24)));
    expect(isChatHistoryDetached(state)).toBe(false);
    expect(renderedChatHistoryMessages(state)).toBe(state.chatMessages);
    expect(chatHistoryNewerCursor(state)).toBeNull();
    expect(chatHistorySnapshotView(state).messages).toBe(state.chatMessages);
  });

  it("closes the range when the newer page carries no further cursor", () => {
    const state = createLiveEnd();
    for (const first of [17, 13, 9]) {
      prependOlderPage(state, first, first + 3);
    }

    applyNewerPage(state, 17, 20, false);

    expect(isChatHistoryDetached(state)).toBe(false);
    expect(seqs(state.chatMessages)).toEqual(seqs(rows(13, 24)));
  });

  it("advances past a newer page whose rows are all hidden", () => {
    const state = createLiveEnd();
    for (const first of [17, 13, 9]) {
      prependOlderPage(state, first, first + 3);
    }

    const plan = planWindowAfterNewerPage(state, cursor("newer", 16), {
      messages: [],
      newerCursor: cursor("newer", 18),
    });
    publishChatHistoryWindowPlan(state, plan!);

    expect(chatHistoryNewerCursor(state)).toBe(cursor("newer", 18));
    expect(seqs(state.chatMessages)).toEqual([...seqs(rows(9, 16)), ...seqs(rows(21, 24))]);
  });

  it("ignores a newer page read with a cursor the window no longer holds", () => {
    const state = createLiveEnd();
    for (const first of [17, 13, 9]) {
      prependOlderPage(state, first, first + 3);
    }

    expect(
      planWindowAfterNewerPage(state, cursor("newer", 99), { messages: rows(17, 20) }),
    ).toBeNull();
  });

  it("drops the history above out-of-memory rows on return to the live end", () => {
    const state = createLiveEnd();
    for (const first of [17, 13, 9]) {
      prependOlderPage(state, first, first + 3);
    }

    expect(releaseChatHistoryWindow(state)).toBe(true);

    expect(seqs(state.chatMessages)).toEqual(seqs(rows(21, 24)));
    expect(state.chatHistoryPagination).toEqual({
      hasMore: true,
      olderCursor: cursor("older", 21),
      totalMessages: 24,
    });
    expect(resolveChatHistoryWindow(state)).toBeNull();
    expect(releaseChatHistoryWindow(state)).toBe(false);
  });

  it("keeps pages still in memory when the reader returns without a dropped range", () => {
    const state = createLiveEnd();
    prependOlderPage(state, 17, 20);

    expect(releaseChatHistoryWindow(state)).toBe(false);
    expect(seqs(state.chatMessages)).toEqual(seqs(rows(17, 24)));
    expect(resolveChatHistoryWindow(state)?.window.pages).toHaveLength(1);
  });

  it("keeps working on the live end while the reader is in history", () => {
    const state = createLiveEnd();
    for (const first of [17, 13, 9]) {
      prependOlderPage(state, first, first + 3);
    }

    // A live message appends to the live end, below the out-of-memory rows.
    publishChatSessionProjectionMessages(state, [...state.chatMessages, message(25)]);

    expect(isChatHistoryDetached(state)).toBe(true);
    expect(seqs(renderedChatHistoryMessages(state))).toEqual(seqs(rows(9, 16)));
    expect(seqs(chatHistorySnapshotView(state).messages)).toEqual(seqs(rows(21, 25)));

    applyNewerPage(state, 17, 21, true);
    expect(seqs(state.chatMessages)).toEqual(seqs(rows(13, 25)));
    expect(isChatHistoryDetached(state)).toBe(false);
  });

  it("forgets the window when the messages it described are replaced", () => {
    const state = createLiveEnd();
    for (const first of [17, 13, 9]) {
      prependOlderPage(state, first, first + 3);
    }

    publishChatSessionProjectionMessages(state, rows(21, 26));

    expect(resolveChatHistoryWindow(state)).toBeNull();
    expect(chatHistoryRequests(state).historyWindow).toBeUndefined();
    expect(renderedChatHistoryMessages(state)).toBe(state.chatMessages);
  });

  it("forgets the window when the transcript changes under the same key", () => {
    const state = createLiveEnd();
    for (const first of [17, 13, 9]) {
      prependOlderPage(state, first, first + 3);
    }

    state.currentSessionId = "session-replaced";

    expect(isChatHistoryDetached(state)).toBe(false);
    expect(chatHistorySnapshotView(state).messages).toBe(state.chatMessages);
  });

  it("keeps its pages when an older page brings only hidden rows", () => {
    const state = createLiveEnd();
    prependOlderPage(state, 17, 20);

    expect(
      planWindowAfterOlderPage(state, {
        added: [],
        readCursor: cursor("older", 17),
        olderCursor: cursor("older", 15),
        newerCursor: cursor("newer", 16),
      }),
    ).toBeNull();
    expect(resolveChatHistoryWindow(state)?.window.pages).toHaveLength(1);
  });

  it("does not start a window without the cursor that reads above the live end", () => {
    const state = createLiveEnd();
    publishChatSessionProjectionMessages(state, [...rows(17, 20), ...state.chatMessages]);

    expect(
      planWindowAfterOlderPage(state, {
        added: rows(17, 20),
        readCursor: undefined,
        newerCursor: cursor("newer", 20),
      }),
    ).toBeNull();
    expect(resolveChatHistoryWindow(state)).toBeNull();
  });

  it("keeps every page when the history end could not be read back", () => {
    const state = createLiveEnd();
    prependOlderPage(state, 17, 20);
    // A page without a newer cursor cannot become the history's end.
    const page = rows(13, 16);
    publishChatSessionProjectionMessages(state, [...page, ...state.chatMessages]);
    planWindowAfterOlderPage(state, {
      added: page,
      readCursor: cursor("older", 17),
      olderCursor: cursor("older", 13),
    });
    prependOlderPage(state, 9, 12);

    expect(isChatHistoryDetached(state)).toBe(false);
    expect(seqs(state.chatMessages)).toEqual(seqs(rows(9, 24)));
  });
});
