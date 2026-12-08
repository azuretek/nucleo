import { visibleChatHistoryMessages } from "../../lib/chat/message-visibility.ts";
import { fetchChatHistoryRange, isHistoryReadClaimCurrent } from "./chat-history-request.ts";
import { commitCurrentChatHistorySnapshot } from "./chat-history-snapshot.ts";
import {
  CHAT_HISTORY_PAGE_SIZE,
  knownChatHistoryTotal,
  olderPaginationForWindow,
  planNewerPageRequest,
  planWindowAfterNewerPage,
  planWindowAfterOlderPage,
  resolveChatHistoryGap,
} from "./chat-history-window.ts";
import { loadChatHistory } from "./chat-history.ts";
import type { ChatHistoryHost, ChatState } from "./chat-state-contract.ts";
import { publishChatSessionProjectionMessages } from "./history-merge.ts";
import { lockChatScroll, type ChatScrollHost } from "./scroll.ts";

export type NewerHistoryPageOutcome =
  | { kind: "applied"; droppedOlder: number }
  | { kind: "reloaded" }
  | { kind: "none" };

// Each retry corrects a moved live end or a byte-capped page; never more than a few.
const NEWER_PAGE_ATTEMPTS = 4;

/**
 * Read the dropped range right below the reader's history back by sequence and
 * apply it to the window. The live end keeps its own messages throughout.
 */
export async function loadNewerChatHistoryPage(
  state: ChatHistoryHost & ChatScrollHost,
  isCurrent: () => boolean,
): Promise<NewerHistoryPageOutcome> {
  let total = knownChatHistoryTotal(state.chatMessages, state.chatHistoryPagination);
  let pageSize = CHAT_HISTORY_PAGE_SIZE;
  for (let attempt = 0; attempt < NEWER_PAGE_ATTEMPTS; attempt += 1) {
    const gap = resolveChatHistoryGap(state)?.gap;
    if (!gap) {
      return { kind: "none" };
    }
    const request = planNewerPageRequest(gap, total, pageSize);
    let page: unknown[] = [];
    if (request.limit > 0) {
      const fetched = await fetchChatHistoryRange(state, request.offset, request.limit);
      if (
        !fetched ||
        !isCurrent() ||
        !isHistoryReadClaimCurrent(state, fetched.claim) ||
        resolveChatHistoryGap(state)?.gap !== gap
      ) {
        return { kind: "none" };
      }
      const result = fetched.result;
      const resultSessionId =
        result.sessionInfo?.sessionId?.trim() || result.sessionId?.trim() || "";
      const expectedSessionId = state.currentSessionId?.trim() ?? "";
      if (expectedSessionId && resultSessionId && resultSessionId !== expectedSessionId) {
        // The transcript was replaced under this key; read its live end again.
        state.chatHistoryGap = null;
        await loadChatHistory(state);
        return { kind: "reloaded" };
      }
      if (typeof result.totalMessages === "number" && result.totalMessages !== total) {
        // The live end moved since the range was planned.
        total = result.totalMessages;
        continue;
      }
      const coveredStart =
        result.hasMore === true && typeof result.nextOffset === "number"
          ? total - result.nextOffset + 1
          : 1;
      if (coveredStart > gap.afterSeq + 1) {
        // The gateway capped the page by bytes; read a smaller range.
        pageSize = Math.max(1, Math.floor(request.limit / 2));
        continue;
      }
      page = Array.isArray(result.messages) ? visibleChatHistoryMessages(result.messages) : [];
    }
    const planned = planWindowAfterNewerPage(state.chatMessages, gap, page, request.closesGap, {
      sessionKey: state.sessionKey,
      sessionId: state.currentSessionId ?? null,
    });
    if (!planned) {
      return { kind: "none" };
    }
    // The reader is in history: the new rows land below them, not under a follow.
    if (!state.chatFollowLocked) {
      lockChatScroll(state);
    }
    publishChatSessionProjectionMessages(state, planned.messages);
    state.chatHistoryGap = planned.gap;
    if (planned.droppedOlder > 0) {
      // The oldest page left memory; the older cursor reads it back on demand.
      state.chatHistoryPagination = olderPaginationForWindow(
        state.chatMessages,
        state.chatHistoryPagination,
      );
    }
    state.lastError = null;
    commitCurrentChatHistorySnapshot(state);
    return { kind: "applied", droppedOlder: planned.droppedOlder };
  }
  return { kind: "none" };
}

/**
 * Publish an older page prepended to the window, keeping three pages: the
 * newest history beyond two pages above the reader is dropped and read back by
 * range when the reader returns.
 */
export function publishOlderPageWindow(
  state: ChatState,
  nextMessages: unknown[],
  deferTrim = false,
): void {
  if (deferTrim) {
    publishChatSessionProjectionMessages(state, nextMessages);
    return;
  }
  trimChatHistoryWindow(state, nextMessages, nextMessages.length - state.chatMessages.length);
}

/** Bound the window, keeping every row above the reader and one page below it. */
export function trimChatHistoryWindow(
  state: ChatState,
  messages: unknown[],
  rowsAboveReader: number,
): void {
  const windowed = planWindowAfterOlderPage(
    messages,
    resolveChatHistoryGap(state)?.gap ?? null,
    { sessionKey: state.sessionKey, sessionId: state.currentSessionId ?? null },
    rowsAboveReader,
  );
  if (windowed.messages !== messages || messages !== state.chatMessages) {
    publishChatSessionProjectionMessages(state, windowed.messages);
  }
  state.chatHistoryGap = windowed.gap;
}

/** Oldest and newest transcript sequence drawn inside the viewport. */
export function visibleTranscriptSeqRange(
  root: HTMLElement | null,
): { first: number; last: number } | null {
  if (!root) {
    return null;
  }
  const viewport = root.getBoundingClientRect();
  let first: number | null = null;
  let last: number | null = null;
  for (const bubble of root.querySelectorAll<HTMLElement>(".chat-bubble[data-message-seq]")) {
    const seq = Number(bubble.dataset.messageSeq);
    const rect = bubble.getBoundingClientRect();
    if (!Number.isSafeInteger(seq) || rect.bottom <= viewport.top || rect.top >= viewport.bottom) {
      continue;
    }
    first = first === null ? seq : Math.min(first, seq);
    last = last === null ? seq : Math.max(last, seq);
  }
  return first === null || last === null ? null : { first, last };
}
