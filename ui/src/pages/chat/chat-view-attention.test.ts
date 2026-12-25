/* @vitest-environment jsdom */
import { createRoot } from "solid-js";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  readShownAttentionSession,
  registerAttentionLatestReader,
  resetShownAttentionSessionForTest,
} from "../../app/attention-view.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { disposeChatView, renderChatInto, renderChatView } from "./chat-view.test-helpers.ts";
import { createChatViewerPresence } from "./chat-viewer-presence.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import { singlePaneLayout } from "./split-layout.ts";

const SESSION = "agent:main:dashboard:session-a";
const OTHER = "agent:main:dashboard:session-b";

beforeEach(() => installTranscriptDomMocks());
afterEach(() => {
  resetChatViewState();
  resetTranscriptTestDom();
  resetShownAttentionSessionForTest();
});

function latestButton(container: Element): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(".chat-scroll-to-bottom");
  if (!button) {
    throw new Error("expected the scroll-to-latest affordance");
  }
  return button;
}

it("rule 2: a reply that arrives while the reader is scrolled up shows a new reply pill that jumps to it", async () => {
  let jumped = 0;
  const onScrollToBottom = () => {
    jumped += 1;
  };
  const container = renderChatView({
    sessionKey: SESSION,
    showNewMessages: true,
    newMessagesBelow: false,
    onScrollToBottom,
  });
  // Away from the live end with nothing new: the plain round button.
  await waitForSolid(() => expect(latestButton(container).dataset.visible).toBe("true"));
  expect(latestButton(container).dataset.newReply).toBe("false");
  expect(latestButton(container).textContent).not.toContain("New reply");

  renderChatInto(container, {
    sessionKey: SESSION,
    showNewMessages: true,
    newMessagesBelow: true,
    onScrollToBottom,
  });
  await waitForSolid(() => expect(latestButton(container).dataset.newReply).toBe("true"));
  expect(latestButton(container).textContent).toContain("New reply");
  // The button keeps its accessible name; the pill's label is what a sighted reader sees.
  expect(latestButton(container).getAttribute("aria-label")).toBe("Scroll to latest");
  latestButton(container).click();
  expect(jumped).toBe(1);
  disposeChatView(container);
});

it("names the session on screen from the page's layout, and reads its pane's place live", () => {
  let atLatest = true;
  registerAttentionLatestReader(SESSION, () => atLatest);
  createRoot((dispose) => {
    const presence = createChatViewerPresence();
    const split = {
      columns: [
        { id: "c1", panes: [{ id: "p1", sessionKey: OTHER }], paneWeights: [1] },
        { id: "c2", panes: [{ id: "p2", sessionKey: SESSION }], paneWeights: [1] },
      ],
      columnWeights: [1, 1],
      activePaneId: "p2",
    };
    presence.sync(undefined, split, false, new Set());
    // The active pane is the one on screen, and its place is read when asked.
    expect(readShownAttentionSession()).toEqual({ sessionKey: SESSION, atLatest: true });
    atLatest = false;
    expect(readShownAttentionSession()).toEqual({ sessionKey: SESSION, atLatest: false });
    // A pane that is not yet bound to its session does not count.
    presence.sync(undefined, split, false, new Set(["p2"]));
    expect(readShownAttentionSession()?.sessionKey).toBe(OTHER);
    presence.sync(undefined, singlePaneLayout("c1", "p1", OTHER), false, new Set());
    expect(readShownAttentionSession()?.sessionKey).toBe(OTHER);
    // Leaving the chat clears it.
    presence.clear();
    expect(readShownAttentionSession()).toBeNull();
    dispose();
  });
});
