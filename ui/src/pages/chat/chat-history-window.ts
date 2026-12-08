import { readSessionMessageSequence } from "@openclaw/gateway-client/browser";
import type { ChatHistoryPagination } from "./chat-history-pagination.ts";

/**
 * Messages per history page. A page is what one older or newer read returns and
 * what the window drops when another page lands. At 200 a page is a few dozen
 * screens of a typical chat, small enough that its response, its prepend and
 * its measurement stay short, and large enough that a reader scrolling steadily
 * crosses a page boundary only every few seconds.
 */
export const CHAT_HISTORY_PAGE_SIZE = 200;
/** Pages kept in memory: the reader's page, one ahead and one behind. */
export const CHAT_HISTORY_WINDOW_PAGES = 3;
export const CHAT_HISTORY_WINDOW_MAX_MESSAGES = CHAT_HISTORY_PAGE_SIZE * CHAT_HISTORY_WINDOW_PAGES;
/** Read the next page when the reader is this many messages from a loaded edge. */
export const CHAT_HISTORY_LOOKAHEAD_MESSAGES = 50;

/**
 * Transcript sequences that are not in memory. The messages above the gap are
 * the history the reader is in; the messages below it are the live end, which
 * the stream, the delta cursor and the saved snapshot keep updating.
 */
export type ChatHistoryGap = {
  sessionKey: string;
  sessionId: string | null;
  /** Newest sequence of the history above the gap. */
  afterSeq: number;
  /** Oldest sequence of the live end below the gap. */
  beforeSeq: number;
};

export type ChatHistoryWindowHost = {
  sessionKey: string;
  currentSessionId?: string | null;
  chatMessages: unknown[];
  chatHistoryGap?: ChatHistoryGap | null;
};

export type ResolvedChatHistoryGap = {
  gap: ChatHistoryGap;
  /** Index of the first live-end message; everything before it is history. */
  liveStart: number;
};

function seqOf(message: unknown): number | null {
  return readSessionMessageSequence(message);
}

function allHaveSeq(messages: readonly unknown[]): boolean {
  return messages.every((message) => seqOf(message) !== null);
}

/** Where the live end starts, or null when the messages no longer show this gap. */
export function splitChatHistoryWindow(
  messages: readonly unknown[],
  gap: Pick<ChatHistoryGap, "afterSeq" | "beforeSeq">,
): number | null {
  let index = 0;
  while (index < messages.length) {
    const seq = seqOf(messages[index]);
    if (seq === null || seq > gap.afterSeq) {
      break;
    }
    index += 1;
  }
  if (index === 0 || index === messages.length) {
    return null;
  }
  const next = seqOf(messages[index]);
  // A message inside the gap means a full read replaced this window.
  if (next !== null && next < gap.beforeSeq) {
    return null;
  }
  return index;
}

/** The current gap, cleared when the session or the messages it described changed. */
export function resolveChatHistoryGap(host: ChatHistoryWindowHost): ResolvedChatHistoryGap | null {
  const gap = host.chatHistoryGap;
  if (!gap) {
    return null;
  }
  const currentSessionId = host.currentSessionId ?? null;
  const liveStart =
    gap.sessionKey === host.sessionKey &&
    (gap.sessionId === null || currentSessionId === null || gap.sessionId === currentSessionId)
      ? splitChatHistoryWindow(host.chatMessages, gap)
      : null;
  if (liveStart === null) {
    host.chatHistoryGap = null;
    return null;
  }
  return { gap, liveStart };
}

// Transcript caches key on array identity, so one window keeps one drawn array.
const renderedHistory = new WeakMap<unknown[], { liveStart: number; messages: unknown[] }>();

/** What the transcript draws: the history above a gap, or everything without one. */
export function renderedChatHistoryMessages(host: ChatHistoryWindowHost): unknown[] {
  const resolved = resolveChatHistoryGap(host);
  if (!resolved) {
    return host.chatMessages;
  }
  const cached = renderedHistory.get(host.chatMessages);
  if (cached?.liveStart === resolved.liveStart) {
    return cached.messages;
  }
  const messages = host.chatMessages.slice(0, resolved.liveStart);
  renderedHistory.set(host.chatMessages, { liveStart: resolved.liveStart, messages });
  return messages;
}

/** Newest transcript sequence this pane knows, live messages included. */
export function knownChatHistoryTotal(
  messages: readonly unknown[],
  pagination: ChatHistoryPagination,
): number {
  let total = pagination.totalMessages ?? 0;
  for (const message of messages) {
    const seq = seqOf(message);
    if (seq !== null && seq > total) {
      total = seq;
    }
  }
  return total;
}

/** Older-history cursor for a window whose oldest message is messages[0]. */
export function olderPaginationForWindow(
  messages: readonly unknown[],
  pagination: ChatHistoryPagination,
): ChatHistoryPagination {
  const oldest = messages.length ? seqOf(messages[0]) : null;
  if (oldest === null) {
    return pagination;
  }
  const total = knownChatHistoryTotal(messages, pagination);
  if (oldest <= 1) {
    return { hasMore: false, totalMessages: total };
  }
  return { hasMore: true, nextOffset: total - oldest + 1, totalMessages: total };
}

type WindowContext = { sessionKey: string; sessionId: string | null };

export type ChatHistoryWindowPlan = {
  messages: unknown[];
  gap: ChatHistoryGap | null;
  /** Messages removed above the reader; the older cursor must follow them. */
  droppedOlder: number;
};

/**
 * Bound the window after an older page was prepended. Without a gap the newest
 * history beyond two pages is dropped, keeping one page at the live end; with
 * a gap the history above it keeps two pages and the live end one. The history
 * always keeps the new rows plus one page below them, where the reader is, even
 * when a gateway answered with more rows than a page.
 */
export function planWindowAfterOlderPage(
  messages: unknown[],
  current: ChatHistoryGap | null,
  context: WindowContext,
  prepended: number,
  pageSize = CHAT_HISTORY_PAGE_SIZE,
): ChatHistoryWindowPlan {
  const keep = Math.max(pageSize * 2, prepended + pageSize);
  const liveStart = current ? splitChatHistoryWindow(messages, current) : null;
  if (current && liveStart !== null) {
    const history = messages.slice(0, Math.min(liveStart, keep));
    const live = trimLiveEnd(messages.slice(liveStart), pageSize);
    const afterSeq = seqOf(history.at(-1));
    const beforeSeq = seqOf(live[0]);
    if (afterSeq === null || beforeSeq === null) {
      return { messages, gap: current, droppedOlder: 0 };
    }
    return {
      messages: [...history, ...live],
      gap: { ...context, afterSeq, beforeSeq },
      droppedOlder: 0,
    };
  }
  if (messages.length <= keep + pageSize) {
    return { messages, gap: null, droppedOlder: 0 };
  }
  const history = messages.slice(0, keep);
  const live = messages.slice(messages.length - pageSize);
  const afterSeq = seqOf(history.at(-1));
  const beforeSeq = seqOf(live[0]);
  // Only sequenced history can be dropped and read back by range.
  if (!allHaveSeq(history) || afterSeq === null || beforeSeq === null || beforeSeq <= afterSeq) {
    return { messages, gap: null, droppedOlder: 0 };
  }
  return {
    messages: [...history, ...live],
    gap: { ...context, afterSeq, beforeSeq },
    droppedOlder: 0,
  };
}

/** Keep the live end to one page by dropping its oldest sequenced messages. */
function trimLiveEnd(live: unknown[], pageSize: number): unknown[] {
  if (live.length <= pageSize) {
    return live;
  }
  const start = live.length - pageSize;
  if (!allHaveSeq(live.slice(0, start + 1))) {
    return live;
  }
  return live.slice(start);
}

export type NewerPageRequest = {
  offset: number;
  limit: number;
  /** Whether this read reaches the live end below the gap. */
  closesGap: boolean;
};

/** The raw transcript range right after the history above the gap. */
export function planNewerPageRequest(
  gap: Pick<ChatHistoryGap, "afterSeq" | "beforeSeq">,
  total: number,
  pageSize = CHAT_HISTORY_PAGE_SIZE,
): NewerPageRequest {
  const end = Math.min(gap.afterSeq + pageSize, gap.beforeSeq - 1);
  const limit = Math.max(0, end - gap.afterSeq);
  return { offset: Math.max(0, total - end), limit, closesGap: end >= gap.beforeSeq - 1 };
}

/**
 * Insert a newer page below the history and drop the oldest page above the
 * reader. When the page reaches the live end the gap closes.
 */
export function planWindowAfterNewerPage(
  messages: unknown[],
  current: ChatHistoryGap,
  page: readonly unknown[],
  closesGap: boolean,
  context: WindowContext,
  pageSize = CHAT_HISTORY_PAGE_SIZE,
): ChatHistoryWindowPlan | null {
  const liveStart = splitChatHistoryWindow(messages, current);
  if (liveStart === null) {
    return null;
  }
  const inside = page.filter((message) => {
    const seq = seqOf(message);
    return seq !== null && seq > current.afterSeq && seq < current.beforeSeq;
  });
  const history = messages.slice(0, liveStart);
  const live = messages.slice(liveStart);
  // One page above the new rows stays: the reader is at the bottom of the history.
  if (closesGap) {
    const merged = [...history, ...inside, ...live];
    const keep = Math.max(
      pageSize * CHAT_HISTORY_WINDOW_PAGES,
      inside.length + live.length + pageSize,
    );
    const droppedOlder = Math.max(0, merged.length - keep);
    return { messages: merged.slice(droppedOlder), gap: null, droppedOlder };
  }
  if (inside.length === 0) {
    return null;
  }
  const grown = [...history, ...inside];
  const droppedOlder = Math.max(0, grown.length - Math.max(pageSize * 2, inside.length + pageSize));
  const kept = grown.slice(droppedOlder);
  const afterSeq = seqOf(kept.at(-1));
  if (afterSeq === null) {
    return null;
  }
  return {
    messages: [...kept, ...live],
    gap: { ...context, afterSeq, beforeSeq: current.beforeSeq },
    droppedOlder,
  };
}

/** Drop the history above the gap so the live end is the whole window again. */
export function planWindowAtLiveEnd(
  messages: unknown[],
  current: ChatHistoryGap,
): unknown[] | null {
  const liveStart = splitChatHistoryWindow(messages, current);
  return liveStart === null ? null : messages.slice(liveStart);
}

/** How many drawn messages lie before (older than) the given sequence. */
export function countMessagesBefore(messages: readonly unknown[], seq: number): number {
  let count = 0;
  for (const message of messages) {
    const value = seqOf(message);
    if (value === null || value >= seq) {
      break;
    }
    count += 1;
  }
  return count;
}

/** How many drawn messages lie after (newer than) the given sequence. */
export function countMessagesAfter(messages: readonly unknown[], seq: number): number {
  let count = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const value = seqOf(messages[index]);
    if (value !== null && value <= seq) {
      break;
    }
    count += 1;
  }
  return count;
}
