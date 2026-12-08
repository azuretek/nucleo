import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { GATEWAY_SERVER_CAPS } from "../../../packages/gateway-protocol/src/server-capabilities.js";
import { ROUTE_FIRST_SCREEN_CALLS } from "../app/route-first-screen-calls.ts";
import { CHAT_BOOT_CONFIG_SECTIONS } from "../lib/config/chat-boot-config-sections.ts";
import {
  controlUiSessionUrl,
  installMockGateway,
  startControlUiE2eServer,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Cache first loading",
  startServer: () => startControlUiE2eServer(),
});
const sessionKey = "agent:main:cached-conversation";
const text = "The cached conversation is available before the server answers.";
// A cold load resolves the route's session, then subscribes and reads the transcript; every
// off-screen call waits until the transcript is drawn.
const chatStartupMethods = [...ROUTE_FIRST_SCREEN_CALLS.chat];
// A warm load draws before hello, then subscribes and reads before route revalidation.
const warmChatStartupMethods = [
  "connect",
  "sessions.messages.subscribe",
  "chat.startup",
  "sessions.resolve",
];

// The whole config.get answer for a realistic config, as a current Gateway returns it.
async function realisticConfigGetResponse() {
  const raw = await readFile(
    new URL("../../../test/fixtures/config/realistic-config.json", import.meta.url),
    "utf8",
  );
  const config = JSON.parse(raw) as Record<string, unknown>;
  return {
    path: "/state/openclaw.json",
    exists: true,
    valid: true,
    hash: "realistic-config-hash",
    raw,
    parsed: config,
    sourceConfig: config,
    resolved: config,
    runtimeConfig: config,
    config,
    issues: [],
    warnings: [],
    legacyIssues: [],
  };
}

suite.define(() => {
  it.each([1, 4])(
    "draws cached history with foreground-only startup at %sx CPU",
    async (cpuRate) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
        async ({ page }) => {
          const cdp = await page.context().newCDPSession(page);
          await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuRate });
          const wholeConfigGet = await realisticConfigGetResponse();
          const wholeConfigGetBytes = new TextEncoder().encode(
            JSON.stringify(wholeConfigGet),
          ).byteLength;
          const gateway = await installMockGateway(page, {
            sessionKey,
            authMethod: "device-token",
            featureCapabilities: [GATEWAY_SERVER_CAPS.CONFIG_GET_SECTIONS],
            methodResponses: { "config.get": wholeConfigGet },
            sessions: [
              { key: sessionKey, kind: "direct", label: "Cached conversation", updatedAt: 1 },
            ],
            historyMessages: [
              { role: "assistant", content: [{ type: "text", text }], timestamp: 1 },
            ],
          });
          await page.addInitScript(() => {
            const bubbleObserver = new MutationObserver(() => {
              if (document.querySelector(".chat-bubble")) {
                Reflect.set(window, "firstBubbleMs", performance.now());
                bubbleObserver.disconnect();
              }
            });
            bubbleObserver.observe(document, { childList: true, subtree: true });
            const observer = new MutationObserver(() => {
              const bubble = document.querySelector(".chat-bubble");
              const textarea = document.querySelector<HTMLTextAreaElement>(
                ".agent-chat__composer-combobox textarea",
              );
              if (
                bubble?.textContent?.includes("The cached conversation is available") &&
                textarea &&
                !textarea.disabled &&
                !textarea.readOnly
              ) {
                const pageGateway = (
                  window as import("../test-helpers/control-ui-e2e.ts").MockGatewayWindow
                ).openclawControlUiE2eGateway;
                Object.assign(window, {
                  firstUsableCalls: pageGateway?.requests.length,
                  firstUsableMs: performance.now(),
                  firstUsableBytes: pageGateway?.requests.reduce(
                    (sum, call) => sum + (call.responseBytes ?? 0),
                    0,
                  ),
                  firstUsableCensus: pageGateway?.requests.map(
                    ({ method, params, sentAt, responseBytes }) =>
                      method === "connect"
                        ? { method, sentAt, responseBytes }
                        : { method, params, sentAt, responseBytes },
                  ),
                });
                observer.disconnect();
              }
            });
            observer.observe(document, { childList: true, subtree: true, attributes: true });
          });
          const coldUrl = controlUiSessionUrl(suite.server.baseUrl, sessionKey);
          await Promise.all([
            page.waitForNavigation({ waitUntil: "domcontentloaded" }),
            page.evaluate((url) => {
              window.location.href = url;
            }, coldUrl),
          ]);
          await page.locator(".chat-bubble", { hasText: text }).first().waitFor();
          const cold = await gateway.getRequests();
          const coldDrawMs = await page.evaluate(() => performance.now());
          const firstMethods = await page.evaluate(() =>
            (Reflect.get(window, "firstUsableCensus") as { method: string }[]).map(
              ({ method }) => method,
            ),
          );
          expect(firstMethods).toEqual(chatStartupMethods);
          // Nothing off-screen leaves before the transcript request.
          expect(cold.findIndex(({ method }) => method === "chat.startup")).toBe(
            chatStartupMethods.indexOf("chat.startup"),
          );
          expect(new Set(firstMethods).size).toBe(firstMethods.length);
          await writeFile(
            path.join(suite.artifactDir, "first-usable-" + cpuRate + "x.json"),
            JSON.stringify(
              await page.evaluate(() => ({
                calls: Reflect.get(window, "firstUsableCensus"),
                drawMs: Reflect.get(window, "firstUsableMs"),
                responseBytes: Reflect.get(window, "firstUsableBytes"),
              })),
              null,
              2,
            ),
          );
          expect(
            await page.evaluate(() => Reflect.get(window, "firstUsableCalls")),
            "first usable transcript admits only foreground prerequisites",
          ).toBeLessThanOrEqual(10);
          expect(await page.evaluate(() => Reflect.get(window, "firstUsableBytes"))).toBeLessThan(
            400_000,
          );
          const firstUsable = await page.evaluate(() => ({
            calls: Reflect.get(window, "firstUsableCensus"),
            drawMs: Reflect.get(window, "firstUsableMs"),
            responseBytes: Reflect.get(window, "firstUsableBytes"),
          }));
          // Off-screen work, config included, leaves once the transcript is drawn.
          await gateway.waitForRequest("config.get");
          await expect
            .poll(async () =>
              (await gateway.getRequests()).some(
                (call) => call.method === "config.get" && call.responseBytes !== undefined,
              ),
            )
            .toBe(true);
          const bootConfigGet = (await gateway.getRequests()).find(
            ({ method }) => method === "config.get",
          );
          await writeFile(
            path.join(suite.artifactDir, "boot-config-get-" + cpuRate + "x.json"),
            JSON.stringify(
              {
                params: bootConfigGet?.params,
                responseBytes: bootConfigGet?.responseBytes,
                wholeConfigGetBytes,
              },
              null,
              2,
            ),
          );
          // The chat screen reads only its sections, never the whole config, at boot.
          expect(bootConfigGet?.params).toEqual({ sections: [...CHAT_BOOT_CONFIG_SECTIONS] });
          expect(bootConfigGet?.responseBytes).toBeLessThan(wholeConfigGetBytes);
          await page.screenshot({
            path: path.join(suite.artifactDir, "cold-" + cpuRate + "x.png"),
          });
          // Flush the existing persistence owner, exactly as backgrounding the page does.
          await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
          await expect
            .poll(() =>
              page.evaluate(async () => {
                const db = await new Promise<IDBDatabase>((resolve, reject) => {
                  const request = indexedDB.open("openclaw-chat-snapshots");
                  request.addEventListener("success", () => resolve(request.result));
                  request.addEventListener("error", () =>
                    reject(request.error ?? new Error("Snapshot read failed")),
                  );
                });
                try {
                  return await new Promise<number>((resolve, reject) => {
                    const request = db.transaction("snapshots").objectStore("snapshots").count();
                    request.addEventListener("success", () => resolve(request.result));
                    request.addEventListener("error", () =>
                      reject(request.error ?? new Error("Snapshot read failed")),
                    );
                  });
                } finally {
                  db.close();
                }
              }),
            )
            .toBeGreaterThan(0);
          await page.waitForFunction(() =>
            Object.keys(localStorage).some((key) =>
              key.startsWith("openclaw.control.bootRecord.v1:"),
            ),
          );
          await page.addInitScript(() => {
            // The mock has already been installed by its earlier initialization script.
            const pageGateway = (
              window as import("../test-helpers/control-ui-e2e.ts").MockGatewayWindow
            ).openclawControlUiE2eGateway;
            pageGateway?.deferNext("connect");
            pageGateway?.deferNext("chat.startup");
          });
          // The harness wraps reload with roster readiness, which intentionally waits
          // behind the held foreground refresh. Use browser navigation directly.
          await Promise.all([
            page.waitForNavigation({ waitUntil: "domcontentloaded" }),
            page.evaluate(() => window.location.reload()),
          ]);
          await gateway.waitForRequest("connect");
          await page.locator(".chat-bubble", { hasText: text }).first().waitFor();
          const warmCachedDrawMs = await page.evaluate(() => Reflect.get(window, "firstBubbleMs"));
          await page.screenshot({
            path: path.join(suite.artifactDir, "warm-connect-held-" + cpuRate + "x.png"),
          });
          expect((await gateway.getRequests()).map(({ method }) => method)).toEqual(["connect"]);
          await gateway.resolveDeferred("connect");
          await gateway.waitForRequest("chat.startup");
          await gateway.waitForRequest("sessions.resolve");
          const warm = await gateway.getRequests();
          const warmDrawMs = await page.evaluate(() => performance.now());
          expect(
            warm.length,
            "held startup admits only foreground prerequisites",
          ).toBeLessThanOrEqual(10);
          expect(warm.map(({ method }) => method)).toEqual(warmChatStartupMethods);
          expect(warm.reduce((sum, call) => sum + (call.responseBytes ?? 0), 0)).toBeLessThan(
            400_000,
          );
          expect(warm.filter((call) => call.method === "chat.startup")).toHaveLength(1);
          expect(warm.filter((call) => call.method === "chat.history")).toHaveLength(0);
          await page.screenshot({
            path: path.join(suite.artifactDir, "warm-refresh-held-" + cpuRate + "x.png"),
          });
          await writeFile(
            path.join(suite.artifactDir, "calls-" + cpuRate + "x.json"),
            JSON.stringify(
              {
                coldDrawMs,
                warmCachedDrawMs,
                warmDrawMs,
                firstUsable,
                coldResponseBytes: cold.reduce((sum, call) => sum + (call.responseBytes ?? 0), 0),
                warmResponseBytes: warm.reduce((sum, call) => sum + (call.responseBytes ?? 0), 0),
                cold: cold.map(({ method, params, sentAt, responseBytes }) =>
                  method === "connect"
                    ? { method, sentAt, responseBytes }
                    : { method, params, sentAt, responseBytes },
                ),
                warm: warm.map(({ method, params, sentAt, responseBytes }) =>
                  method === "connect"
                    ? { method, sentAt, responseBytes }
                    : { method, params, sentAt, responseBytes },
                ),
              },
              null,
              2,
            ),
          );
          await gateway.resolveDeferred("chat.startup");
          await gateway.waitForRequest("config.get");
          expect(
            (await gateway.getRequests())
              .filter((call) => call.method === "config.get")
              .map(({ params }) => params),
          ).toEqual([{ sections: [...CHAT_BOOT_CONFIG_SECTIONS] }]);
        },
      );
    },
  );
});
