import type { CDPSession, Locator, Page } from "playwright";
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
// Three pages of 200 (chat-history-window.ts). Kept literal so the same test
// measures a build that has no window at all.
const CHAT_HISTORY_WINDOW_MAX_MESSAGES = 3 * 200;
// Growth allowed from the first screen, after a forced collection. A three-page
// window measures about 5.5 MiB here at the top and back at the live end;
// keeping every message measured 7.7 MiB at the top and 10 MiB back at the end.
const HEAP_GROWTH_BUDGET_BYTES = 8 * 1024 * 1024;
// Returning to the live end must not keep what the way up loaded: the window
// measured slightly less there than at the top, keeping every message 2.3 MiB more.
const HEAP_RETURN_BUDGET_BYTES = 1024 * 1024;

type HistoryWindowTestWindow = MockGatewayWindow & {
  historyWindowTranscript: unknown[];
  historyWindowAppend: (seq: number, text: string) => void;
};

type PaneElement = HTMLElement & { state: { chatMessages: unknown[] } };

async function storedMessageCount(pane: Locator): Promise<number> {
  return pane.evaluate((element) => (element as PaneElement).state.chatMessages.length);
}

async function heapUsedAfterGc(cdp: CDPSession): Promise<number> {
  for (let pass = 0; pass < 3; pass += 1) {
    await cdp.send("HeapProfiler.collectGarbage");
  }
  const usage = await cdp.send("Runtime.getHeapUsage");
  return usage.usedSize;
}

async function installPagedTranscript(page: Page) {
  await page.addInitScript(
    ({ length, sessionKey, sessionId }) => {
      const owner = window as unknown as HistoryWindowTestWindow;
      const detail = "History detail for the reader, long enough to weigh like a real turn. ";
      const message = (seq: number, text?: string) => ({
        role: seq % 2 ? "user" : "assistant",
        content: [{ type: "text", text: text ?? `Transcript entry ${seq}. ${detail.repeat(12)}` }],
        timestamp: 1_800_000_000_000 + seq,
        __openclaw: { id: `window-${seq}`, seq },
      });
      const transcript = Array.from({ length }, (_, index) => message(index + 1));
      owner.historyWindowTranscript = transcript;
      // Mirrors the gateway: offset counts back from the newest message.
      const readPage = (params: unknown) => {
        const request = (params ?? {}) as { limit?: number; offset?: number };
        const total = transcript.length;
        const limit = Math.max(1, Math.min(request.limit ?? 80, 1000));
        const end = Math.max(0, total - (request.offset ?? 0));
        const start = Math.max(0, end - limit);
        return {
          messages: transcript.slice(start, end),
          hasMore: start > 0,
          ...(start > 0 ? { nextOffset: total - start } : {}),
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
        gateway.setRequestHandler(method, ({ params, respond }) => respond(readPage(params)));
      }
      owner.historyWindowAppend = (seq, text) => {
        const live = message(seq, text);
        transcript.push(live);
        gateway.emit("session.message", {
          sessionKey,
          sessionId,
          session: gateway.getSessionRow(sessionKey),
          messageId: live["__openclaw"].id,
          messageSeq: seq,
          message: live,
        });
      };
    },
    { length: TRANSCRIPT_LENGTH, sessionKey: SESSION_KEY, sessionId: SESSION_ID },
  );
}

suite.define(() => {
  it("keeps a fixed history window and a bounded heap while scrolling a long chat to the top and back", async () => {
    const context = await suite.newBrowserContext({
      locale: "en-US",
      serviceWorkers: "block",
      viewport: { height: 900, width: 1280 },
    });
    const page = await context.newPage();
    await installMockGateway(page, {
      sessionKey: SESSION_KEY,
      sessions: [{ key: SESSION_KEY, sessionId: SESSION_ID }],
    });
    await installPagedTranscript(page);
    const cdp = await context.newCDPSession(page);
    try {
      await page.goto(`${suite.server.baseUrl}chat`);
      const pane = page.locator(".chat-pane-cache__pane--active");
      const thread = pane.locator(".chat-thread");
      await thread.getByText(/^Transcript entry 2000\./).waitFor();
      await waitForChatScrollIdle(page);
      const heapAtStart = await heapUsedAfterGc(cdp);
      const samples: number[] = [await storedMessageCount(pane)];
      const renderedSamples: number[] = [];
      const sample = async () => {
        samples.push(await storedMessageCount(pane));
        renderedSamples.push(await thread.locator(".chat-bubble[data-message-id]").count());
      };

      await thread.hover();
      const firstEntry = thread.getByText(/^Transcript entry 1\./);
      const topDeadline = Date.now() + 180_000;
      while (!(await firstEntry.isVisible())) {
        expect(Date.now(), "scrolling must reach the first message").toBeLessThan(topDeadline);
        await page.mouse.wheel(0, -3000);
        await page.waitForTimeout(40);
        await sample();
      }
      await waitForChatScrollIdle(page);
      await sample();
      const heapAtTop = await heapUsedAfterGc(cdp);

      // A message arriving while the reader is at the top must not be lost.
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
      const bottomDeadline = Date.now() + 180_000;
      while (!(await liveEntry.isVisible())) {
        expect(Date.now(), "scrolling back must reach the live message").toBeLessThan(
          bottomDeadline,
        );
        await page.mouse.wheel(0, 3000);
        await page.waitForTimeout(40);
        await sample();
      }
      await waitForChatScrollIdle(page);
      await sample();
      const heapAtBottom = await heapUsedAfterGc(cdp);
      const result = {
        transcriptLength: TRANSCRIPT_LENGTH,
        windowBound: CHAT_HISTORY_WINDOW_MAX_MESSAGES,
        maxStoredMessages: Math.max(...samples),
        maxRenderedBubbles: Math.max(...renderedSamples),
        heapAtStartBytes: heapAtStart,
        heapAtTopBytes: heapAtTop,
        heapAtBottomBytes: heapAtBottom,
        heapGrowthToTopBytes: heapAtTop - heapAtStart,
        heapGrowthToBottomBytes: heapAtBottom - heapAtStart,
      };
      console.log(`chat-history-window ${JSON.stringify(result)}`);
      expect(
        result.maxStoredMessages,
        "the pane must keep at most three pages of history in memory (plus the live message)",
      ).toBeLessThanOrEqual(CHAT_HISTORY_WINDOW_MAX_MESSAGES + 1);
      expect(result.maxRenderedBubbles).toBeLessThanOrEqual(CHAT_HISTORY_WINDOW_MAX_MESSAGES);
      expect(
        result.heapGrowthToTopBytes,
        "scrolling to the top must not grow the heap with every page read",
      ).toBeLessThan(HEAP_GROWTH_BUDGET_BYTES);
      expect(
        result.heapGrowthToBottomBytes,
        "after scrolling back to the live end the heap must stay within the window budget",
      ).toBeLessThan(HEAP_GROWTH_BUDGET_BYTES);
      expect(
        heapAtBottom - heapAtTop,
        "scrolling back down must release the pages it drops",
      ).toBeLessThan(HEAP_RETURN_BUDGET_BYTES);
      // Back at the live end, the newest messages are contiguous and the live one is last.
      const tail = await pane.evaluate((element) =>
        (element as PaneElement).state.chatMessages
          .slice(-3)
          .map((entry) => (entry as { __openclaw?: { seq?: number } })["__openclaw"]?.seq),
      );
      expect(tail).toEqual([1999, 2000, 2001]);
    } finally {
      await cdp.detach().catch(() => undefined);
      await suite.closeBrowserContext(context);
    }
  });

  it("keeps the message being read in place when a newer page lands and the oldest page is dropped", async () => {
    const context = await suite.newBrowserContext({
      locale: "en-US",
      serviceWorkers: "block",
      viewport: { height: 900, width: 1280 },
    });
    const page = await context.newPage();
    await installMockGateway(page, {
      sessionKey: SESSION_KEY,
      sessions: [{ key: SESSION_KEY, sessionId: SESSION_ID }],
    });
    await installPagedTranscript(page);
    try {
      await page.goto(`${suite.server.baseUrl}chat`);
      const pane = page.locator(".chat-pane-cache__pane--active");
      const thread = pane.locator(".chat-thread");
      await thread.getByText(/^Transcript entry 2000\./).waitFor();
      await waitForChatScrollIdle(page);
      await thread.hover();
      const firstEntry = thread.getByText(/^Transcript entry 1\./);
      const deadline = Date.now() + 180_000;
      while (!(await firstEntry.isVisible())) {
        expect(Date.now()).toBeLessThan(deadline);
        await page.mouse.wheel(0, -3000);
        await page.waitForTimeout(40);
      }
      await waitForChatScrollIdle(page);
      // Hold newer reads so the anchor can be measured before and after one lands.
      await page.evaluate(() => {
        const owner = window as unknown as HistoryWindowTestWindow & {
          heldHistory: Array<() => void>;
        };
        owner.heldHistory = [];
        const gateway = owner.openclawControlUiE2eGateway!;
        const transcript = owner.historyWindowTranscript;
        gateway.setRequestHandler("chat.history", ({ params, respond }) => {
          const request = (params ?? {}) as { limit?: number; offset?: number };
          const total = transcript.length;
          const end = Math.max(0, total - (request.offset ?? 0));
          const start = Math.max(0, end - Math.max(1, Math.min(request.limit ?? 80, 1000)));
          owner.heldHistory.push(() =>
            respond({
              messages: transcript.slice(start, end),
              hasMore: start > 0,
              ...(start > 0 ? { nextOffset: total - start } : {}),
              totalMessages: total,
              sessionId: "history-window-session",
            }),
          );
        });
      });
      const held = () =>
        page.evaluate(
          () => (window as unknown as { heldHistory: Array<() => void> }).heldHistory.length,
        );
      const holdDeadline = Date.now() + 120_000;
      while ((await held()) === 0) {
        expect(Date.now(), "scrolling down must request the newer page").toBeLessThan(holdDeadline);
        await page.mouse.wheel(0, 600);
        await page.waitForTimeout(60);
      }
      await waitForChatScrollIdle(page);
      const before = await thread.evaluate((element) => {
        const viewport = element.getBoundingClientRect();
        const bubble = [
          ...element.querySelectorAll<HTMLElement>(".chat-bubble[data-message-seq]"),
        ].find((candidate) => candidate.getBoundingClientRect().top >= viewport.top);
        return bubble
          ? { seq: bubble.dataset.messageSeq!, top: bubble.getBoundingClientRect().top }
          : null;
      });
      expect(before).not.toBeNull();
      const storedBefore = await storedMessageCount(pane);
      const firstSeqBefore = await pane.evaluate(
        (element) =>
          ((element as PaneElement).state.chatMessages[0] as { __openclaw: { seq: number } })[
            "__openclaw"
          ].seq,
      );
      await page.evaluate(() => {
        const owner = window as unknown as { heldHistory: Array<() => void> };
        for (const release of owner.heldHistory.splice(0)) {
          release();
        }
      });
      await expect
        .poll(() =>
          pane.evaluate(
            (element) =>
              ((element as PaneElement).state.chatMessages[0] as { __openclaw: { seq: number } })[
                "__openclaw"
              ].seq,
          ),
        )
        .toBeGreaterThan(firstSeqBefore);
      await waitForChatScrollIdle(page);
      const after = await thread.evaluate((element, seq) => {
        const bubble = element.querySelector<HTMLElement>(
          `.chat-bubble[data-message-seq="${seq}"]`,
        );
        return bubble ? bubble.getBoundingClientRect().top : null;
      }, before!.seq);
      expect(after, "the message being read must stay rendered").not.toBeNull();
      expect(
        Math.abs(after! - before!.top),
        "dropping the oldest page must not move the message being read",
      ).toBeLessThanOrEqual(2);
      expect(await storedMessageCount(pane)).toBeLessThanOrEqual(
        Math.max(storedBefore, CHAT_HISTORY_WINDOW_MAX_MESSAGES),
      );
    } finally {
      await suite.closeBrowserContext(context);
    }
  });
});
