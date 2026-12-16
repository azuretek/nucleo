import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import type { MockGatewayWindow } from "../test-helpers/control-ui-e2e-contract.ts";
import {
  createChatFlowE2eSuite,
  installMockGateway,
  waitForChatScrollIdle,
} from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();
const SESSION_KEY = "agent:main:main";
const SESSION_ID = "history-window-session";
const TRANSCRIPT_LENGTH = 2000;
const STARTUP_LENGTH = 80;
// Three pages of 200 (chat-history-window.ts), kept literal so the same test
// measures a build without a window. The live end is the startup tail here.
const CHAT_HISTORY_WINDOW_MAX_MESSAGES = 3 * 200;

type HistoryWindowTestWindow = MockGatewayWindow & {
  historyWindowTranscript: unknown[];
  historyWindowRead: (params: unknown) => unknown;
  historyWindowAppend: (seq: number, text: string) => void;
  heldHistory?: Array<() => void>;
};

type PaneElement = HTMLElement & { state: { chatMessages: unknown[] } };

function storedMessageCount(pane: Locator): Promise<number> {
  return pane.evaluate((element) => (element as PaneElement).state.chatMessages.length);
}

function storedSeqs(pane: Locator): Promise<number[]> {
  return pane.evaluate((element) =>
    (element as PaneElement).state.chatMessages.map(
      (entry) => (entry as { __openclaw: { seq: number } })["__openclaw"].seq,
    ),
  );
}

/** Mirrors the gateway's page cursors: older reads above a row, newer reads below it. */
async function installPagedTranscript(page: Page) {
  await page.addInitScript(
    ({ length, startup, sessionKey, sessionId }) => {
      const owner = window as unknown as HistoryWindowTestWindow;
      const detail = "History detail for the reader, long enough to weigh like a real turn. ";
      const message = (seq: number, text?: string) => ({
        role: seq % 2 ? "user" : "assistant",
        content: [{ type: "text", text: text ?? `Transcript entry ${seq}. ${detail.repeat(6)}` }],
        timestamp: 1_800_000_000_000 + seq,
        __openclaw: { id: `window-${seq}`, seq },
      });
      const transcript = Array.from({ length }, (_, index) => message(index + 1));
      owner.historyWindowTranscript = transcript;
      owner.historyWindowRead = (params) => {
        const request = (params ?? {}) as { cursor?: string; limit?: number };
        const total = transcript.length;
        const limit = Math.max(1, Math.min(request.limit ?? startup, 1000));
        const [direction, anchor] = (request.cursor ?? "").split(":");
        let first: number;
        let last: number;
        if (direction === "older") {
          last = Number(anchor) - 1;
          first = Math.max(1, last - limit + 1);
        } else if (direction === "newer") {
          first = Number(anchor) + 1;
          last = Math.min(total, first + limit - 1);
        } else {
          last = total;
          first = Math.max(1, total - startup + 1);
        }
        return {
          messages: transcript.slice(first - 1, last),
          hasMore: first > 1,
          ...(first > 1 ? { olderCursor: `older:${first}` } : {}),
          ...(direction && last < total ? { newerCursor: `newer:${last}` } : {}),
          totalMessages: total,
          sessionId,
          thinkingLevel: null,
        };
      };
      const gateway = owner.openclawControlUiE2eGateway;
      if (!gateway) {
        throw new Error("Mock Gateway is unavailable");
      }
      for (const method of ["chat.history", "chat.startup"]) {
        gateway.setRequestHandler(method, ({ params, respond }) =>
          respond(owner.historyWindowRead(params)),
        );
      }
      owner.historyWindowAppend = (seq, text) => {
        const live = message(seq, text);
        transcript.push(live);
        gateway.emit("session.message", {
          sessionKey,
          sessionId,
          messageId: live["__openclaw"].id,
          messageSeq: seq,
          message: live,
        });
      };
    },
    {
      length: TRANSCRIPT_LENGTH,
      startup: STARTUP_LENGTH,
      sessionKey: SESSION_KEY,
      sessionId: SESSION_ID,
    },
  );
}

async function openLongChat() {
  const context = await suite.newBrowserContext({
    locale: "en-US",
    serviceWorkers: "block",
    viewport: { height: 900, width: 1280 },
  });
  const page = await context.newPage();
  await installMockGateway(page, {
    sessionKey: SESSION_KEY,
    sessions: [{ key: SESSION_KEY, sessionId: SESSION_ID }],
    subscriptionInitialHistory: false,
  });
  await installPagedTranscript(page);
  await page.goto(`${suite.server.baseUrl}chat`);
  const pane = page.locator(".chat-pane-cache__pane--active");
  const thread = pane.locator(".chat-thread");
  await thread.getByText(/^Transcript entry 2000\./).waitFor();
  await waitForChatScrollIdle(page);
  await thread.hover();
  return { context, page, pane, thread };
}

// One older page per reader gesture: the pane reads history only on fresh
// upward intent, which needs input to pause longer than its intent idle window.
const GESTURE_PAUSE_MS = 300;

async function scrollToFirstEntry(page: Page, thread: Locator, sample?: () => Promise<void>) {
  const firstEntry = thread.getByText(/^Transcript entry 1\./);
  const deadline = Date.now() + 150_000;
  while (!(await firstEntry.isVisible())) {
    expect(Date.now(), "scrolling must reach the first message").toBeLessThan(deadline);
    await page.mouse.wheel(0, -1_000_000);
    await page.waitForTimeout(GESTURE_PAUSE_MS);
    await sample?.();
  }
  await waitForChatScrollIdle(page);
}

suite.define(() => {
  it("keeps a fixed history window while scrolling a long chat to the top and back", async () => {
    const { context, page, pane, thread } = await openLongChat();
    try {
      const samples: number[] = [await storedMessageCount(pane)];
      const sample = async () => {
        samples.push(await storedMessageCount(pane));
      };

      await scrollToFirstEntry(page, thread, sample);
      await sample();

      // A message arriving while the reader is at the top joins the live end.
      await page.evaluate(() =>
        (window as unknown as HistoryWindowTestWindow).historyWindowAppend(
          2001,
          "Live entry 2001 arrived while the reader was at the top.",
        ),
      );
      await sample();

      const liveEntry = thread.getByText(
        "Live entry 2001 arrived while the reader was at the top.",
      );
      const deadline = Date.now() + 150_000;
      while (!(await liveEntry.isVisible())) {
        expect(Date.now(), "scrolling back must reach the live message").toBeLessThan(deadline);
        await page.mouse.wheel(0, 1_000_000);
        await page.waitForTimeout(GESTURE_PAUSE_MS);
        await sample();
      }
      await waitForChatScrollIdle(page);
      await sample();
      console.log(
        `chat-history-window ${JSON.stringify({
          transcriptLength: TRANSCRIPT_LENGTH,
          windowBound: CHAT_HISTORY_WINDOW_MAX_MESSAGES,
          maxStoredMessages: Math.max(...samples),
        })}`,
      );
      expect(
        Math.max(...samples),
        "the pane must keep at most three pages of history in memory (plus the live message)",
      ).toBeLessThanOrEqual(CHAT_HISTORY_WINDOW_MAX_MESSAGES + 1);
      // Back at the live end, the stored messages are one contiguous transcript.
      const seqs = await storedSeqs(pane);
      expect(seqs.slice(-3)).toEqual([1999, 2000, 2001]);
      expect(seqs.every((seq, index) => index === 0 || seq === seqs[index - 1]! + 1)).toBe(true);
    } finally {
      await suite.closeBrowserContext(context);
    }
  });

  it("keeps the message being read in place when a newer page lands and the oldest page leaves", async () => {
    const { context, page, pane, thread } = await openLongChat();
    try {
      await scrollToFirstEntry(page, thread);
      // Hold newer reads so the anchor can be measured before and after one lands.
      await page.evaluate(() => {
        const owner = window as unknown as HistoryWindowTestWindow;
        owner.heldHistory = [];
        owner.openclawControlUiE2eGateway!.setRequestHandler(
          "chat.history",
          ({ params, respond }) => {
            owner.heldHistory!.push(() => respond(owner.historyWindowRead(params)));
          },
        );
      });
      const held = () =>
        page.evaluate(() => (window as unknown as HistoryWindowTestWindow).heldHistory!.length);
      const deadline = Date.now() + 120_000;
      while ((await held()) === 0) {
        expect(Date.now(), "scrolling down must request the newer page").toBeLessThan(deadline);
        await page.mouse.wheel(0, 600);
        await page.waitForTimeout(60);
      }
      await waitForChatScrollIdle(page);
      const before = await thread.evaluate((element) => {
        const viewport = element.getBoundingClientRect();
        const bubble = [
          ...element.querySelectorAll<HTMLElement>(".chat-bubble[data-message-id]"),
        ].find((candidate) => candidate.getBoundingClientRect().top >= viewport.top);
        return bubble
          ? { id: bubble.dataset.messageId!, top: bubble.getBoundingClientRect().top }
          : null;
      });
      expect(before).not.toBeNull();
      const firstSeqBefore = (await storedSeqs(pane))[0]!;
      await page.evaluate(() => {
        for (const release of (window as unknown as HistoryWindowTestWindow).heldHistory!.splice(
          0,
        )) {
          release();
        }
      });
      await expect.poll(async () => (await storedSeqs(pane))[0]).toBeGreaterThan(firstSeqBefore);
      await waitForChatScrollIdle(page);
      const after = await thread.evaluate((element, id) => {
        const bubble = element.querySelector<HTMLElement>(
          `.chat-bubble[data-message-id="${CSS.escape(id)}"]`,
        );
        return bubble ? bubble.getBoundingClientRect().top : null;
      }, before!.id);
      expect(after, "the message being read must stay rendered").not.toBeNull();
      expect(
        Math.abs(after! - before!.top),
        "dropping the oldest page must not move the message being read",
      ).toBeLessThanOrEqual(2);
      expect(await storedMessageCount(pane)).toBeLessThanOrEqual(CHAT_HISTORY_WINDOW_MAX_MESSAGES);
    } finally {
      await suite.closeBrowserContext(context);
    }
  });
});
