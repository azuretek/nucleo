import { describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { createGatewayBrowserClientFixture } from "./chat-application-context.test-support.ts";
import { isChatHistoryDetached } from "./chat-history-window.ts";
import {
  appendChatThread,
  createRefreshChatPane,
  createTestChatPane,
  nativeHistoryMessage,
  nativeHistorySeq,
  type TestChatPane,
} from "./chat-pane-history.test-support.ts";
import { readChatSessionSnapshot } from "./session-message-cache.ts";

type Page = { messages: unknown[]; olderCursor?: string; newerCursor?: string };

function rows(first: number, last: number) {
  return Array.from({ length: last - first + 1 }, (_, index) =>
    nativeHistoryMessage(first + index),
  );
}

function seqs(messages: readonly unknown[]) {
  return messages.map(nativeHistorySeq);
}

/**
 * A 24-message transcript read in pages of four. Older cursors read the page
 * above a boundary; newer cursors read the rows below one.
 */
const transcript: Record<string, Page> = {
  "older-21": { messages: rows(17, 20), olderCursor: "older-17", newerCursor: "newer-20" },
  "older-17": { messages: rows(13, 16), olderCursor: "older-13", newerCursor: "newer-16" },
  "older-13": { messages: rows(9, 12), olderCursor: "older-9", newerCursor: "newer-12" },
  "newer-16": { messages: rows(17, 20), olderCursor: "older-17", newerCursor: "newer-20" },
  // The last newer read reaches the live end and has nothing below it.
  "newer-20": { messages: rows(21, 24), olderCursor: "older-21" },
};

function transcriptRequest() {
  return vi.fn(async (_method: string, params?: unknown) => {
    const cursor = (params as { cursor?: string } | undefined)?.cursor;
    const page = transcript[cursor ?? ""];
    if (!page) {
      throw new Error(`no scripted page for cursor ${String(cursor)}`);
    }
    return { ...page, hasMore: Boolean(page.olderCursor), totalMessages: 24 };
  });
}

function showLiveEnd(state: { chatMessages: unknown[]; chatHistoryPagination: unknown }) {
  state.chatMessages = rows(21, 24);
  state.chatHistoryPagination = { hasMore: true, olderCursor: "older-21", totalMessages: 24 };
}

function createWindowPane() {
  const request = transcriptRequest();
  const { pane, state } = createTestChatPane({
    client: { request } as unknown as GatewayBrowserClient,
  });
  showLiveEnd(state);
  return { pane: pane as WindowPane, state, request };
}

/** A pane that renders its transcript props. */
function createRenderedWindowPane() {
  const request = transcriptRequest();
  const { pane, state } = createRefreshChatPane(createGatewayBrowserClientFixture({ request }));
  showLiveEnd(state);
  // SAFETY: The render test host forwards the protected history surface.
  return { pane: pane as unknown as WindowPane, state, request };
}

type WindowPane = TestChatPane & {
  loadNewerMessages: () => Promise<boolean>;
  evaluateHistoryEdge: () => void;
  releaseHistoryWindow: () => void;
  presented: boolean;
  render: () => void;
  chatProps?: {
    messages: unknown[];
    showNewMessages?: boolean;
    stream?: string | null;
  };
};

async function readToTop(pane: Pick<TestChatPane, "loadOlderMessages">) {
  for (let page = 0; page < 3; page += 1) {
    expect(await pane.loadOlderMessages(false)).toBe(true);
  }
}

describe("chat pane history window", () => {
  it("drops the newest history after three older pages and draws only the reader's pages", async () => {
    const { pane, state } = createRenderedWindowPane();

    await readToTop(pane);

    expect(seqs(state.chatMessages)).toEqual([...seqs(rows(9, 16)), ...seqs(rows(21, 24))]);
    expect(isChatHistoryDetached(state)).toBe(true);
    pane.render();
    expect(seqs(pane.chatProps?.messages ?? [])).toEqual(seqs(rows(9, 16)));
    // The live end is below the reader: offer the way back to it.
    expect(pane.chatProps?.showNewMessages).toBe(true);
    expect(pane.chatProps?.stream).toBeNull();
  });

  it("never saves the rows above out-of-memory history", async () => {
    const { pane, state } = createWindowPane();

    await readToTop(pane);

    const snapshot = readChatSessionSnapshot(state.chatMessagesBySession!, state, {
      sessionKey: state.sessionKey,
    });
    expect(seqs(snapshot?.messages ?? [])).toEqual(seqs(rows(21, 24)));
    expect(snapshot?.pagination).toMatchObject({ hasMore: true, olderCursor: "older-21" });
  });

  it("reads the dropped rows back on the way down until the live end joins", async () => {
    const { pane, state, request } = createRenderedWindowPane();
    const windowPane = pane;
    await readToTop(pane);

    expect(await windowPane.loadNewerMessages()).toBe(true);
    expect(request).toHaveBeenLastCalledWith(
      "chat.history",
      expect.objectContaining({ cursor: "newer-16", limit: 200 }),
      expect.anything(),
    );
    // The oldest page left memory above the reader; its cursor reads it again.
    expect(seqs(state.chatMessages)).toEqual(seqs(rows(13, 24)));
    expect(state.chatHistoryPagination).toMatchObject({ hasMore: true, olderCursor: "older-13" });
    expect(isChatHistoryDetached(state)).toBe(true);
    // The reader stays in history: new rows land below, never under a follow.
    expect(state.chatFollowLocked).toBe(true);

    expect(await windowPane.loadNewerMessages()).toBe(true);
    expect(seqs(state.chatMessages)).toEqual(seqs(rows(13, 24)));
    expect(isChatHistoryDetached(state)).toBe(false);
    pane.render();
    expect(pane.chatProps?.messages).toBe(state.chatMessages);
    expect(await windowPane.loadNewerMessages()).toBe(false);
  });

  it("reads newer rows when the reader reaches the bottom of held history", async () => {
    const { pane, state, request } = createWindowPane();
    const windowPane = pane;
    await readToTop(pane);
    windowPane.presented = true;
    windowPane.visuallyPresented = true;
    state.connected = true;
    appendChatThread(pane, { clientHeight: 500, scrollHeight: 2_000, scrollTop: 1_500 });

    windowPane.evaluateHistoryEdge();

    await vi.waitFor(() =>
      expect(request).toHaveBeenLastCalledWith(
        "chat.history",
        expect.objectContaining({ cursor: "newer-16" }),
        expect.anything(),
      ),
    );
  });

  it("returns to the live end on a jump to latest", async () => {
    const { pane, state } = createRenderedWindowPane();
    await readToTop(pane);
    // The mounted pane installs this hook on its page state at connection.
    state.chatReleaseHistoryWindow ??= () => pane.releaseHistoryWindow();

    state.scrollToBottom();

    expect(seqs(state.chatMessages)).toEqual(seqs(rows(21, 24)));
    expect(state.chatHistoryPagination).toMatchObject({ hasMore: true, olderCursor: "older-21" });
    expect(isChatHistoryDetached(state)).toBe(false);
    pane.render();
    expect(pane.chatProps?.messages).toBe(state.chatMessages);
  });

  it("keeps loaded pages on a jump to latest when nothing left memory", async () => {
    const { pane, state } = createRenderedWindowPane();
    expect(await pane.loadOlderMessages(false)).toBe(true);
    state.chatReleaseHistoryWindow ??= () => pane.releaseHistoryWindow();

    state.scrollToBottom();

    expect(seqs(state.chatMessages)).toEqual(seqs(rows(17, 24)));
  });
});
