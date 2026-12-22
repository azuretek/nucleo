import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Cache first loading" });
// A single-segment literal is also a slug candidate, so only the saved roster can prove it
// is an exact key before the Gateway answers.
const sessionKey = "agent:main:cached-conversation";
const text = "The cached conversation is available before the server answers.";

suite.define(() => {
  it.each([1, 4])("draws a saved literal chat before hello at %sx CPU", async (cpuRate) => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuRate });
        const gateway = await installMockGateway(page, {
          sessionKey,
          authMethod: "device-token",
          sessions: [
            { key: sessionKey, kind: "direct", label: "Cached conversation", updatedAt: 1 },
          ],
          historyMessages: [{ role: "assistant", content: [{ type: "text", text }], timestamp: 1 }],
        });
        await page.addInitScript(() => {
          const bubbleObserver = new MutationObserver(() => {
            if (document.querySelector(".chat-bubble")) {
              Reflect.set(window, "firstBubbleMs", performance.now());
              bubbleObserver.disconnect();
            }
          });
          bubbleObserver.observe(document, { childList: true, subtree: true });
        });
        const coldUrl = controlUiSessionUrl(suite.server.baseUrl, sessionKey);
        await Promise.all([
          page.waitForNavigation({ waitUntil: "domcontentloaded" }),
          page.evaluate((url) => {
            window.location.href = url;
          }, coldUrl),
        ]);
        await page.locator(".chat-bubble", { hasText: text }).first().waitFor();
        const coldFirstBubbleMs = await page.evaluate(() => Reflect.get(window, "firstBubbleMs"));
        await writeFile(
          path.join(suite.artifactDir, `cold-${cpuRate}x.json`),
          JSON.stringify({ coldFirstBubbleMs }, null, 2),
        );
        await page.screenshot({ path: path.join(suite.artifactDir, `cold-${cpuRate}x.png`) });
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
                const count = (store: string) =>
                  new Promise<number>((resolve, reject) => {
                    if (!db.objectStoreNames.contains(store)) {
                      resolve(0);
                      return;
                    }
                    const request = db.transaction(store).objectStore(store).count();
                    request.addEventListener("success", () => resolve(request.result));
                    request.addEventListener("error", () =>
                      reject(request.error ?? new Error("Snapshot read failed")),
                    );
                  });
                return Math.min(await count("snapshots"), await count("sidebarSnapshots"));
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
        });
        // The harness wraps navigation with roster readiness, which intentionally waits
        // behind the held handshake. Use browser navigation directly.
        // Open the plain literal path a person types or bookmarks: its one segment could
        // also be a slug, which is what used to send the route to the Gateway first.
        const warmUrl = new URL("/chat/main/cached-conversation", suite.server.baseUrl).href;
        await Promise.all([
          page.waitForNavigation({ waitUntil: "domcontentloaded" }),
          page.evaluate((url) => {
            window.location.href = url;
          }, warmUrl),
        ]);
        await gateway.waitForRequest("connect");
        // The handshake is still held: the bubble can only come from the saved roster and
        // transcript, which proves the exact key without asking the Gateway.
        await page.locator(".chat-bubble", { hasText: text }).first().waitFor();
        const warmCachedDrawMs = await page.evaluate(() => Reflect.get(window, "firstBubbleMs"));
        expect(typeof warmCachedDrawMs).toBe("number");
        await page.screenshot({
          path: path.join(suite.artifactDir, `warm-connect-held-${cpuRate}x.png`),
        });
        expect((await gateway.getRequests()).map(({ method }) => method)).toEqual(["connect"]);
        await gateway.resolveDeferred("connect");
        // After hello the saved chat subscribes to live updates for its exact key.
        const subscribe = await gateway.waitForRequest("sessions.messages.subscribe");
        expect(subscribe.params).toMatchObject({ key: sessionKey });
        await page.locator(".chat-bubble", { hasText: text }).first().waitFor();
        const warm = (await gateway.getRequests()).map(({ method }) => method);
        await writeFile(
          path.join(suite.artifactDir, `warm-calls-${cpuRate}x.json`),
          JSON.stringify({ warmCachedDrawMs, warm }, null, 2),
        );
        expect(warm[0]).toBe("connect");
        expect(warm.filter((method) => method === "chat.history")).toHaveLength(0);
        // A cold load at 4x CPU draws the first usable chat in under 3 s. Asserted last so a
        // slow cold load still records the warm case above.
        expect(typeof coldFirstBubbleMs).toBe("number");
        if (cpuRate === 4) {
          expect(coldFirstBubbleMs).toBeLessThan(3000);
        }
      },
    );
  });
});
