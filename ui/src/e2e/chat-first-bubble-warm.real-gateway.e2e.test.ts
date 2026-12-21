import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { waitForControlUiDocument } from "../../../src/commands/control-ui-handoff.js";
import { appendTranscriptMessage } from "../../../src/config/sessions/session-accessor.js";
import { ensureGatewayOwnerProfile } from "../../../src/state/user-profiles.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { enterControlUiSession } from "../test-helpers/control-ui-session-entry.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const key = "agent:main:cached-conversation";
const text = "Synthetic cached conversation proves first bubble readiness.";
let instance: OpenClawTestInstance;
const suite = createControlUiE2eSuite({
  name: "Chat first bubble warm",
  startServerBeforeBrowser: true,
  setupTimeoutMs: 240_000,
  async startServer() {
    instance = await createOpenClawTestInstance({
      name: "first-bubble",
      env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined },
      config: {
        gateway: { controlUi: { enabled: true } },
        cron: { enabled: false },
        agents: {
          ownership: "explicit",
          entries: { main: { identity: { name: "Synthetic assistant" } } },
        },
        models: { catalogRefresh: { enabled: false } },
        plugins: { allow: [] },
      },
    });
    ensureGatewayOwnerProfile("Synthetic Viewer", { env: instance.env });
    await instance.startGateway();
    return { baseUrl: "http://127.0.0.1:" + instance.port + "/", close: () => instance.cleanup() };
  },
});

type Call = { method: string; sentMs: number; responseMs?: number };

suite.define(() => {
  it("draws a saved chat at 4x CPU while the Gateway connection is held", async () => {
    const run = async (args: string[]) => {
      const result = await instance.cli(args);
      expect(result.code, result.stdout + result.stderr).toBe(0);
      return result.stdout;
    };
    const readiness = await waitForControlUiDocument({
      url: suite.server.baseUrl,
      timeoutMs: 120_000,
    });
    expect(readiness.ready, JSON.stringify(readiness)).toBe(true);
    const created = JSON.parse(
      await run([
        "gateway",
        "call",
        "sessions.create",
        "--json",
        "--params",
        JSON.stringify({ key, agentId: "main", label: "Cached conversation" }),
      ]),
    ) as { sessionId: string };
    await appendTranscriptMessage(
      { agentId: "main", sessionKey: key, sessionId: created.sessionId, env: instance.env },
      {
        message: {
          role: "assistant",
          content: [{ type: "text", text }],
          timestamp: 1780000000000,
        },
      },
    );
    const samples: unknown[] = [];
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
        await page.addInitScript(() => {
          localStorage.setItem("openclaw:control-ui:community-invite:v2", "dismissed");
          new MutationObserver((_, observer) => {
            if (document.querySelector(".chat-bubble")) {
              Reflect.set(window, "firstBubbleMs", performance.now());
              observer.disconnect();
            }
          }).observe(document, { subtree: true, childList: true });
        });
        let hold = false;
        let release: (() => void) | undefined;
        let markHeld: (() => void) | undefined;
        const connectHeld = new Promise<void>((resolve) => {
          markHeld = resolve;
        });
        let calls: Call[] = [];
        await page.routeWebSocket("ws://127.0.0.1:" + instance.port + "/**", (socket) => {
          const server = socket.connectToServer();
          const pending = new Map<string, Call>();
          socket.onMessage((message) => {
            const frame = JSON.parse(message.toString()) as { id?: string; method?: string };
            if (frame.method && frame.id) {
              const call = { method: frame.method, sentMs: Date.now() };
              pending.set(frame.id, call);
              calls.push(call);
            }
            if (frame.method === "connect" && hold) {
              release = () => server.send(message);
              markHeld?.();
            } else {
              server.send(message);
            }
          });
          server.onMessage((message) => {
            const frame = JSON.parse(message.toString()) as { id?: string };
            const call = frame.id ? pending.get(frame.id) : undefined;
            if (call && frame.id) {
              call.responseMs = Date.now();
              pending.delete(frame.id);
            }
            socket.send(message);
          });
        });
        const handoff = JSON.parse(await run(["dashboard", "--json"])) as { browserUrl: string };
        const url = new URL("/chat/main/cached-conversation", suite.server.baseUrl);
        url.hash = new URL(handoff.browserUrl).hash;
        const bubble = page.locator(".chat-bubble", { hasText: text }).first();

        // Cold: sign in through the dashboard handoff and draw the chat from the Gateway.
        await page.goto(url.toString(), { waitUntil: "domcontentloaded" });
        await enterControlUiSession(page);
        await bubble.waitFor({ timeout: 60_000 });
        samples.push({
          phase: "cold",
          firstBubbleMs: await page.evaluate(() => Reflect.get(window, "firstBubbleMs")),
          calls: calls.map((call) => ({ ...call })),
        });

        // The saved roster and transcript are what a warm load draws from.
        await page
          .locator('aside.sidebar[data-snapshot-saved="true"]')
          .waitFor({ state: "attached" });
        await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
        await page.waitForFunction(() =>
          Object.keys(localStorage).some((storageKey) =>
            storageKey.startsWith("openclaw.control.bootRecord.v1:"),
          ),
        );

        // Warm: the saved chat draws while the Gateway has not answered connect.
        hold = true;
        calls = [];
        await page.reload({ waitUntil: "domcontentloaded" });
        await bubble.waitFor({ timeout: 30_000 });
        await connectHeld;
        samples.push({
          phase: "warm-connect-held",
          firstBubbleMs: await page.evaluate(() => Reflect.get(window, "firstBubbleMs")),
          calls: calls.map((call) => ({ ...call })),
        });
        await fs.writeFile(
          path.join(suite.artifactDir, "first-bubble.json"),
          JSON.stringify(samples, null, 2),
        );
        expect(calls.map((call) => call.method)).toEqual(["connect"]);
        expect(calls[0]?.responseMs).toBeUndefined();

        hold = false;
        release?.();
        await expect
          .poll(() =>
            evaluateControlUiContext(page, (application) => application.gateway.snapshot.phase),
          )
          .toBe("connected");
      },
    );
  }, 300_000);
});
