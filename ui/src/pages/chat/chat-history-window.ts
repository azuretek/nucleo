import { nativeHistoryMessageSourceIdentity } from "../../lib/chat/history-message-identity.ts";
import type { ChatHistoryPagination } from "./chat-history-pagination.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import type { ChatState } from "./chat-state-contract.ts";
import { publishChatSessionProjectionMessages } from "./history-merge.ts";

/**
 * Pages kept in memory (each read with CHAT_HISTORY_PAGE_LIMIT rows): the
 * reader's page, the page beyond it, and the live end.
 */
export const CHAT_HISTORY_WINDOW_PAGES = 3;
const HISTORY_PAGES = CHAT_HISTORY_WINDOW_PAGES - 1;

/** One read page above the live end, identified by its newest transcript row. */
export type ChatHistoryWindowPage = {
  /** Source identity of the newest row this page contributed. */
  last: string;
  /** Reads the rows above this page. */
  olderCursor?: string;
  /** Reads the rows below this page. */
  newerCursor?: string;
};

/**
 * History pages the reader scrolled into, oldest first, above the live end.
 * The live end is everything after the newest page: the tail, the stream, the
 * delta cursor and the saved snapshot keep updating it while the reader is in
 * history. With `detached`, the rows between the newest page and the live end
 * are not in memory and are read back with that page's newer cursor.
 */
export type ChatHistoryWindow = {
  sessionKey: string;
  sessionId: string | null;
  /** Reads the rows directly above the live end. */
  liveCursor: string;
  pages: ChatHistoryWindowPage[];
  detached: boolean;
};

export type ChatHistoryWindowHost = {
  sessionKey: string;
  currentSessionId?: string | null;
  chatMessages: unknown[];
  chatHistoryPagination: ChatHistoryPagination;
};

type ResolvedChatHistoryWindow = {
  window: ChatHistoryWindow;
  /** Exclusive end index of each page in chatMessages, oldest first. */
  ends: number[];
  /** Index of the first live-end message. */
  liveStart: number;
};

function sourceOf(message: unknown): string | null {
  return nativeHistoryMessageSourceIdentity(message);
}

function newestSource(messages: readonly unknown[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const source = sourceOf(messages[index]);
    if (source) {
      return source;
    }
  }
  return null;
}

/** Page ends in order, or null when the messages no longer show these pages. */
function locatePages(messages: readonly unknown[], pages: readonly ChatHistoryWindowPage[]) {
  const ends: number[] = [];
  let index = 0;
  for (const page of pages) {
    while (index < messages.length && sourceOf(messages[index]) !== page.last) {
      index += 1;
    }
    if (index >= messages.length) {
      return null;
    }
    // Projected siblings of one transcript row share its source identity.
    while (index < messages.length && sourceOf(messages[index]) === page.last) {
      index += 1;
    }
    ends.push(index);
  }
  return ends;
}

export function clearChatHistoryWindow(owner: object): void {
  delete chatHistoryRequests(owner).historyWindow;
}

/** The current window, cleared once the session or the messages it described changed. */
export function resolveChatHistoryWindow(
  state: ChatHistoryWindowHost,
): ResolvedChatHistoryWindow | null {
  const requests = chatHistoryRequests(state);
  const window = requests.historyWindow;
  if (!window) {
    return null;
  }
  const sessionId = state.currentSessionId ?? null;
  const ends =
    window.sessionKey === state.sessionKey &&
    (window.sessionId === null || sessionId === null || window.sessionId === sessionId)
      ? locatePages(state.chatMessages, window.pages)
      : null;
  if (!ends || ends.length === 0) {
    delete requests.historyWindow;
    return null;
  }
  return { window, ends, liveStart: ends.at(-1)! };
}

/** Whether rows between the reader's history and the live end are out of memory. */
export function isChatHistoryDetached(state: ChatHistoryWindowHost): boolean {
  return resolveChatHistoryWindow(state)?.window.detached === true;
}

// Transcript caches key on array identity, so one window keeps one drawn array.
const renderedHistory = new WeakMap<unknown[], { liveStart: number; messages: unknown[] }>();

/** What the transcript draws: the history above out-of-memory rows, or everything. */
export function renderedChatHistoryMessages(state: ChatHistoryWindowHost): unknown[] {
  const resolved = resolveChatHistoryWindow(state);
  if (!resolved?.window.detached) {
    return state.chatMessages;
  }
  const cached = renderedHistory.get(state.chatMessages);
  if (cached?.liveStart === resolved.liveStart) {
    return cached.messages;
  }
  const messages = state.chatMessages.slice(0, resolved.liveStart);
  renderedHistory.set(state.chatMessages, { liveStart: resolved.liveStart, messages });
  return messages;
}

function livePagination(
  window: ChatHistoryWindow,
  pagination: ChatHistoryPagination,
): ChatHistoryPagination {
  return {
    hasMore: true,
    olderCursor: window.liveCursor,
    ...(pagination.totalMessages !== undefined ? { totalMessages: pagination.totalMessages } : {}),
  };
}

/**
 * What the saved snapshot holds: always one contiguous transcript ending at the
 * live end, so a later start never draws out-of-memory rows as a seam.
 */
export function chatHistorySnapshotView(state: ChatHistoryWindowHost): {
  messages: unknown[];
  pagination: ChatHistoryPagination;
} {
  const resolved = resolveChatHistoryWindow(state);
  if (!resolved?.window.detached) {
    return { messages: state.chatMessages, pagination: state.chatHistoryPagination };
  }
  return {
    messages: state.chatMessages.slice(resolved.liveStart),
    pagination: livePagination(resolved.window, state.chatHistoryPagination),
  };
}

/** The cursor that reads the out-of-memory rows below the reader's history. */
export function chatHistoryNewerCursor(state: ChatHistoryWindowHost): string | null {
  const resolved = resolveChatHistoryWindow(state);
  return resolved?.window.detached ? (resolved.window.pages.at(-1)?.newerCursor ?? null) : null;
}

export type ChatHistoryWindowPlan = {
  messages: unknown[];
  pagination?: ChatHistoryPagination;
};

/**
 * Record an older page that was just prepended, then keep three pages: the
 * newest history beyond two pages is dropped and read back by cursor when the
 * reader returns, with the live end staying in memory as the third page.
 */
export function planWindowAfterOlderPage(
  state: ChatHistoryWindowHost,
  page: {
    added: readonly unknown[];
    readCursor: string | null | undefined;
    olderCursor?: string;
    newerCursor?: string;
  },
): ChatHistoryWindowPlan | null {
  const requests = chatHistoryRequests(state);
  if (page.added.length === 0) {
    // Hidden or overlapping rows only move the older cursor; the pages stand.
    return null;
  }
  const last = newestSource(page.added);
  const current = resolveChatHistoryWindow(state);
  if (!last) {
    // A page of rows without sources cannot be read back; keep everything.
    delete requests.historyWindow;
    return null;
  }
  if (!current && !page.readCursor) {
    return null;
  }
  const entry: ChatHistoryWindowPage = {
    last,
    ...(page.olderCursor ? { olderCursor: page.olderCursor } : {}),
    ...(page.newerCursor ? { newerCursor: page.newerCursor } : {}),
  };
  const window: ChatHistoryWindow = current
    ? { ...current.window, pages: [entry, ...current.window.pages] }
    : {
        sessionKey: state.sessionKey,
        sessionId: state.currentSessionId ?? null,
        liveCursor: page.readCursor!,
        pages: [entry],
        detached: false,
      };
  requests.historyWindow = window;
  const resolved = resolveChatHistoryWindow(state);
  if (!resolved || window.pages.length <= HISTORY_PAGES) {
    return null;
  }
  const kept = window.pages.slice(0, HISTORY_PAGES);
  // Only a page that can read its successor back may become the history's end.
  if (!kept.at(-1)!.newerCursor) {
    return null;
  }
  const historyEnd = resolved.ends[HISTORY_PAGES - 1]!;
  requests.historyWindow = { ...window, pages: kept, detached: true };
  return {
    messages: [
      ...state.chatMessages.slice(0, historyEnd),
      ...state.chatMessages.slice(resolved.liveStart),
    ],
  };
}

export type NewerChatHistoryPage = {
  messages?: unknown[];
  olderCursor?: string;
  newerCursor?: string;
};

/**
 * Insert a page read below the reader's history, closing the out-of-memory
 * range when the page reaches the live end, then drop the oldest pages above
 * the reader so three pages stay in memory.
 */
export function planWindowAfterNewerPage(
  state: ChatHistoryWindowHost,
  requestedCursor: string,
  page: NewerChatHistoryPage,
): ChatHistoryWindowPlan | null {
  const resolved = resolveChatHistoryWindow(state);
  if (!resolved?.window.detached || resolved.window.pages.at(-1)?.newerCursor !== requestedCursor) {
    return null;
  }
  const { window, ends, liveStart } = resolved;
  const history = state.chatMessages.slice(0, liveStart);
  const live = state.chatMessages.slice(liveStart);
  const liveSources = new Set<string>();
  for (const message of live) {
    const source = sourceOf(message);
    if (source) {
      liveSources.add(source);
    }
  }
  const rows = page.messages ?? [];
  const overlap = rows.findIndex((message) => {
    const source = sourceOf(message);
    return source !== null && liveSources.has(source);
  });
  const closes = overlap >= 0 || !page.newerCursor;
  const inside = overlap >= 0 ? rows.slice(0, overlap) : rows;
  const last = newestSource(inside);
  let pages = window.pages;
  if (last) {
    pages = [
      ...pages,
      {
        last,
        ...(page.olderCursor ? { olderCursor: page.olderCursor } : {}),
        ...(page.newerCursor && !closes ? { newerCursor: page.newerCursor } : {}),
      },
    ];
  } else if (!closes) {
    // Hidden rows still move the read position toward the live end.
    pages = [...pages.slice(0, -1), { ...pages.at(-1)!, newerCursor: page.newerCursor }];
  }
  let messages = [...history, ...inside, ...live];
  let pagination: ChatHistoryPagination | undefined;
  let next: ChatHistoryWindow = { ...window, pages, detached: !closes };
  if (pages.length > HISTORY_PAGES) {
    const dropped = pages.length - HISTORY_PAGES;
    const oldest = pages[dropped]!;
    // Only a page that can read its predecessor back may become the history's top.
    if (oldest.olderCursor) {
      messages = messages.slice(ends[dropped - 1]!);
      next = { ...next, pages: pages.slice(dropped) };
      pagination = {
        hasMore: true,
        olderCursor: oldest.olderCursor,
        ...(state.chatHistoryPagination.totalMessages !== undefined
          ? { totalMessages: state.chatHistoryPagination.totalMessages }
          : {}),
      };
    }
  }
  chatHistoryRequests(state).historyWindow = next;
  return { messages, ...(pagination ? { pagination } : {}) };
}

/**
 * Return to the live end: drop the history above out-of-memory rows, as a jump
 * to latest or a send does. Returns the live-end plan, or null when nothing is
 * out of memory.
 */
export function planWindowAtLiveEnd(
  state: ChatHistoryWindowHost,
): Required<ChatHistoryWindowPlan> | null {
  const resolved = resolveChatHistoryWindow(state);
  if (!resolved?.window.detached) {
    return null;
  }
  clearChatHistoryWindow(state);
  return {
    messages: state.chatMessages.slice(resolved.liveStart),
    pagination: livePagination(resolved.window, state.chatHistoryPagination),
  };
}

/** Publish a window plan: the live end keeps its rows, the history its page bounds. */
export function publishChatHistoryWindowPlan(state: ChatState, plan: ChatHistoryWindowPlan): void {
  publishChatSessionProjectionMessages(state, plan.messages);
  if (plan.pagination) {
    state.chatHistoryPagination = plan.pagination;
  }
}

/**
 * Return the pane to the live end. Pages still in memory stay; only history
 * above out-of-memory rows is dropped. False when nothing was dropped.
 */
export function releaseChatHistoryWindow(state: ChatState): boolean {
  const plan = planWindowAtLiveEnd(state);
  if (!plan) {
    return false;
  }
  publishChatHistoryWindowPlan(state, plan);
  return true;
}
