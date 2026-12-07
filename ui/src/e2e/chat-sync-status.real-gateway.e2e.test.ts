// Release-only browser proof: real Gateway history, a socket proxy that holds or answers busy, and a page that leaves and resumes.
import fs from "node:fs/promises";
import path from "node:path";
import type { Page, WebSocketRoute } from "playwright";
import { expect, it } from "vitest";
import { appendTranscriptMessages } from "../../../src/config/sessions/session-accessor.js";
import {
  createGatewaySuiteHarness,
  gatewayReplyMock,
  installGatewayTestHooks,
  prepareGatewayReplyRuntimeForTest,
  testState,
  writeSessionStore,
} from "../../../src/gateway/test-helpers.js";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

installGatewayTestHooks({ scope: "suite" });
let gateway: Awaited<ReturnType<typeof createGatewaySuiteHarness>>;
const suite = createControlUiE2eSuite({
  name: "Chat sync status with a controlled Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    testState.gatewayAuth = { mode: "none" };
    testState.gatewayControlUi = {
      root: path.resolve("dist/control-ui"),
      dangerouslyDisableDeviceAuth: true,
    };
    gateway = await createGatewaySuiteHarness({
      serverOptions: { auth: { mode: "none" }, bind: "loopback", controlUiEnabled: true },
    });
    return { baseUrl: "http://127.0.0.1:" + gateway.port + "/", close: () => gateway.close() };
  },
});

type HistoryMode = "pass" | "hold" | "busy";
const HISTORY_METHODS = new Set(["chat.startup", "chat.history"]);
const BUSY_ERROR = {
  code: "UNAVAILABLE",
  message:
    "The gateway is busy: Session history work waited 9 s and did not start. Please try again.",
  retryable: true,
  retryAfterMs: 500,
  details: { reason: "worker_queue" },
};

/** Proxies the page socket to the real Gateway; history reads can be held or answered busy. */
async function installHistoryProxy(page: Page, port: number) {
  const control = {
    mode: "pass" as HistoryMode,
    blocked: false,
    dropEvents: false,
    dropped: 0,
    held: [] as Array<() => void>,
    busyAnswers: 0,
    reads: [] as Array<{ method: string; mode: HistoryMode; cursor: boolean }>,
  };
  const live = new Set<WebSocketRoute>();
  await page.routeWebSocket(
    (url) => url.port === String(port),
    (socket) => {
      if (control.blocked) {
        void socket.close({ code: 1001, reason: "fixture page away" });
        return;
      }
      live.add(socket);
      const server = socket.connectToServer();
      socket.onMessage((message) => {
        let frame: { type?: string; id?: string; method?: string; params?: { cursor?: unknown } };
        try {
          frame = JSON.parse(message.toString());
        } catch {
          server.send(message);
          return;
        }
        if (frame.type === "req" && frame.method && HISTORY_METHODS.has(frame.method)) {
          control.reads.push({
            method: frame.method,
            mode: control.mode,
            cursor: typeof frame.params?.cursor === "string",
          });
          if (control.mode === "busy") {
            control.busyAnswers += 1;
            socket.send(
              JSON.stringify({ type: "res", id: frame.id, ok: false, error: BUSY_ERROR }),
            );
            return;
          }
          if (control.mode === "hold") {
            control.held.push(() => server.send(message));
            return;
          }
        }
        server.send(message);
      });
      server.onMessage((message) => {
        // A suspended page never runs the handlers for what arrives while it is away.
        if (control.dropEvents && message.toString().startsWith('{"type":"event"')) {
          control.dropped += 1;
          return;
        }
        socket.send(message);
      });
      socket.onClose((code, reason) => {
        live.delete(socket);
        void server.close({ code: code ?? 1000, reason });
      });
      server.onClose((code, reason) => {
        live.delete(socket);
        void socket.close({ code: code ?? 1000, reason });
      });
    },
  );
  return {
    control,
    /** The phone suspends the page: hidden, and its socket is gone until it returns. */
    async leave() {
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "hidden",
        });
        Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      control.blocked = true;
      await Promise.all(
        [...live].map((socket) => socket.close({ code: 1001, reason: "page away" })),
      );
    },
    /** Hidden for a while with its socket open, as a phone leaves a page it will come back to. */
    async hide() {
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "hidden",
        });
        Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.waitForTimeout(1500);
    },
    async resume() {
      control.blocked = false;
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "visible",
        });
        Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("online"));
      });
    },
    release() {
      control.mode = "pass";
      for (const send of control.held.splice(0)) {
        send();
      }
    },
  };
}

/** What the page shows about loading, sync and busy state, read from the DOM. */
async function readIndicators(page: Page) {
  return page.evaluate(() => {
    const visible = (element: Element) => {
      const box = (element as HTMLElement).getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    };
    const count = (selector: string) =>
      [...document.querySelectorAll(selector)].filter((element) => visible(element)).length;
    const sync = document.querySelector("[data-chat-sync]");
    return {
      sync: sync && visible(sync) ? sync.getAttribute("data-chat-sync") : null,
      syncText: sync && visible(sync) ? (sync.textContent ?? "").replace(/\s+/g, " ").trim() : null,
      spinners: count(".btn__spinner"),
      stopButtons: count(".chat-send-btn--stop"),
      runSpinners: count(".session-run-spinner"),
      ariaBusy: count('[aria-busy="true"]'),
      skeletons: count(".skeleton"),
      historyNotice: [...document.querySelectorAll(".chat-history-error")]
        .filter((element) => visible(element))
        .map((element) => (element.textContent ?? "").replace(/\s+/g, " ").trim()),
      composerStatus: [...document.querySelectorAll(".agent-chat__composer-status")]
        .filter((element) => visible(element))
        .map((element) => (element.textContent ?? "").replace(/\s+/g, " ").trim()),
    };
  });
}

suite.define(() => {
  it("shows catching up, busy with its reason and idle, and reconciles the chat after resume", async () => {
    const artifactDir = createControlUiE2eArtifactDir("chat-sync-status");
    const key = "agent:main:sync-proof";
    const sessionId = "sync-proof-session";
    const storePath = path.join(
      process.env.OPENCLAW_STATE_DIR!,
      "agents/main/sessions/sessions.json",
    );
    testState.sessionStorePath = storePath;
    await writeSessionStore({ entries: { [key]: { sessionId, updatedAt: Date.now() } } });
    const append = (texts: string[]) =>
      appendTranscriptMessages(
        { agentId: "main", sessionKey: key, sessionId, storePath },
        {
          config: {},
          messages: texts.map((text, index) => ({
            message: {
              role: index % 2 === 0 ? "user" : "assistant",
              content: [{ type: "text", text }],
              timestamp: Date.now() + index,
            },
          })),
        },
      );
    await append(
      Array.from({ length: 6 }, (_, index) => "Earlier message " + String(index + 1) + "."),
    );
    const timeline: Array<Record<string, unknown>> = [];
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        await page.addInitScript(() =>
          localStorage.setItem(
            "openclaw:control-ui:community-invite",
            JSON.stringify({ dismissedAtMs: 1770000000000 }),
          ),
        );
        const proxy = await installHistoryProxy(page, gateway.port);
        const observe = async (label: string) => {
          const state = {
            label,
            ...(await readIndicators(page)),
            reads: proxy.control.reads.length,
          };
          timeline.push(state);
          await page.screenshot({ path: path.join(artifactDir, label + ".png") });
          return state;
        };
        const newest = (text: string) => page.getByText(text, { exact: true });
        await page.goto(suite.server.baseUrl + "chat/main/sync-proof");
        await waitForControlUiGatewayReady(page);
        await newest("Earlier message 6.").waitFor();
        await expect.poll(async () => (await readIndicators(page)).spinners).toBe(0);
        const loaded = await observe("00-loaded");

        // 1. The page comes back while its catch-up read is still running.
        await proxy.leave();
        await append(["Newer reply written while the page was away."]);
        proxy.control.mode = "hold";
        const readsBeforeResume = proxy.control.reads.length;
        await proxy.resume();
        await expect.poll(() => proxy.control.held.length).toBeGreaterThan(0);
        await page.waitForTimeout(300);
        const catchingUp = await observe("01-catching-up");
        proxy.release();
        await newest("Newer reply written while the page was away.").waitFor();
        await page.waitForTimeout(500);
        const caughtUp = await observe("02-caught-up");

        // 2. The page comes back while the gateway answers every history read busy.
        await proxy.leave();
        await append(["Second reply written while the gateway was busy."]);
        proxy.control.mode = "busy";
        await proxy.resume();
        await expect.poll(() => proxy.control.busyAnswers).toBeGreaterThan(0);
        await page.waitForTimeout(400);
        const busy = await observe("03-busy");
        await page.waitForTimeout(6000);
        const busyLater = await observe("04-busy-settled");
        proxy.control.mode = "pass";
        // The next return to the page reconciles without a reload or a tap.
        await proxy.hide();
        await proxy.resume();
        let reconciled = true;
        try {
          await newest("Second reply written while the gateway was busy.").waitFor({
            timeout: 8000,
          });
        } catch {
          reconciled = false;
        }
        await page.waitForTimeout(500);
        const afterBusy = await observe("05-after-busy-resume");

        // 3. The socket survived, but the page missed what was written while it was hidden.
        await proxy.hide();
        await append(["Third reply written while the page was hidden."]);
        await proxy.resume();
        let caughtUpLive = true;
        try {
          await newest("Third reply written while the page was hidden.").waitFor({ timeout: 8000 });
        } catch {
          caughtUpLive = false;
        }
        await page.waitForTimeout(500);
        const afterHidden = await observe("06-after-hidden-resume");

        // 4. A run that finishes while the page is away must not leave it looking busy.
        const finishWhileAway = async (label: string, away: () => Promise<void>, text: string) => {
          let finish: (() => void) | undefined;
          const replied = new Promise<void>((resolve) => {
            gatewayReplyMock.mockImplementationOnce(
              () =>
                new Promise((reply) => {
                  finish = () => {
                    reply({ text });
                    resolve();
                  };
                }),
            );
          });
          const composer = page.locator("textarea:visible").first();
          await composer.fill("Please answer while I am away (" + label + ").");
          await composer.press("Enter");
          await expect.poll(() => finish !== undefined).toBe(true);
          await page.locator(".chat-send-btn--stop").first().waitFor();
          const running = await observe(label + "-running");
          await away();
          finish!();
          await replied;
          await page.waitForTimeout(1000);
          proxy.control.dropEvents = false;
          await proxy.resume();
          let shown = true;
          try {
            await newest(text).waitFor({ timeout: 8000 });
          } catch {
            shown = false;
            const transcript = await page
              .locator("openclaw-app")
              .evaluate((element) =>
                (element as HTMLElement).innerText.replace(/\s+/g, " ").slice(-1200),
              );
            console.log(
              "[chat-sync-status] " + label + " reply not shown; page tail: " + transcript,
            );
          }
          await page.waitForTimeout(1000);
          const after = await observe(label + "-after-resume");
          return { running, after, shown };
        };
        await prepareGatewayReplyRuntimeForTest({ force: true });
        const closedRun = await finishWhileAway(
          "07-run-socket-closed",
          () => proxy.leave(),
          "Reply that finished while the socket was closed.",
        );
        const openRun = await finishWhileAway(
          "08-run-socket-open",
          async () => {
            proxy.control.dropEvents = true;
            await proxy.hide();
          },
          "Reply that finished while the page missed its events.",
        );
        await fs.writeFile(
          path.join(artifactDir, "timeline.json"),
          JSON.stringify(
            { timeline, reads: proxy.control.reads, reconciled, caughtUpLive, closedRun, openRun },
            null,
            2,
          ),
        );
        console.log(
          "[chat-sync-status] timeline " +
            JSON.stringify({ timeline, reconciled, caughtUpLive, readsBeforeResume }),
        );

        expect(loaded.sync).toBeNull();
        expect(catchingUp.sync).toBe("catching-up");
        expect(caughtUp.sync).toBeNull();
        expect(caughtUp.spinners + caughtUp.ariaBusy + caughtUp.skeletons).toBe(0);
        expect(busy.sync).toBe("busy");
        expect(busy.syncText).toMatch(/gateway is busy/i);
        expect(busyLater.sync === "busy" || busyLater.sync === "failed").toBe(true);
        expect(reconciled).toBe(true);
        expect(afterBusy.sync).toBeNull();
        expect(afterBusy.spinners + afterBusy.ariaBusy + afterBusy.skeletons).toBe(0);
        expect(caughtUpLive).toBe(true);
        expect(afterHidden.sync).toBeNull();
        for (const run of [closedRun, openRun]) {
          expect(run.running.stopButtons).toBeGreaterThan(0);
          expect(run.shown).toBe(true);
          expect(run.after.stopButtons + run.after.runSpinners).toBe(0);
          expect(run.after.sync).toBeNull();
        }
      },
    );
  });
});
