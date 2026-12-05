import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import {
  controlUiSessionUrl,
  installMockGateway,
  startControlUiE2eServer,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Cache first loading",
  startServer: () => startControlUiE2eServer(undefined, { source: true }),
});
const sessionKey = "agent:main:cached-conversation";
const text = "The cached conversation is available before the server answers.";

suite.define(() => {
  it("draws the warm transcript while its authoritative refresh is held", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          sessionKey,
          authMethod: "token",
          sessions: [
            { key: sessionKey, kind: "direct", label: "Cached conversation", updatedAt: 1 },
          ],
          historyMessages: [{ role: "assistant", content: [{ type: "text", text }], timestamp: 1 }],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await page.locator(".chat-bubble", { hasText: text }).first().waitFor();
        const cold = await gateway.getRequests();
        const coldDrawMs = await page.evaluate(() => performance.now());
        await page.screenshot({ path: path.join(suite.artifactDir, "cold.png") });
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
        await page.addInitScript(() => {
          // The mock has already been installed by its earlier initialization script.
          const pageGateway = (
            window as import("../test-helpers/control-ui-e2e.ts").MockGatewayWindow
          ).openclawControlUiE2eGateway;
          pageGateway?.deferNext("chat.startup");
        });
        // The harness wraps reload with roster readiness, which intentionally waits
        // behind the held foreground refresh. Use browser navigation directly.
        await Promise.all([
          page.waitForNavigation({ waitUntil: "domcontentloaded" }),
          page.evaluate(() => window.location.reload()),
        ]);
        await gateway.waitForRequest("chat.startup");
        await page.locator(".chat-bubble", { hasText: text }).first().waitFor();
        const warm = await gateway.getRequests();
        const warmDrawMs = await page.evaluate(() => performance.now());
        expect(warm.filter((call) => call.method === "chat.startup")).toHaveLength(1);
        expect(warm.filter((call) => call.method === "chat.history")).toHaveLength(0);
        await page.screenshot({ path: path.join(suite.artifactDir, "warm-refresh-held.png") });
        await writeFile(
          path.join(suite.artifactDir, "calls.json"),
          JSON.stringify(
            {
              coldDrawMs,
              warmDrawMs,
              cold: cold.map(({ method, params }) =>
                method === "connect" ? { method } : { method, params },
              ),
              warm: warm.map(({ method, params }) =>
                method === "connect" ? { method } : { method, params },
              ),
            },
            null,
            2,
          ),
        );
        await gateway.resolveDeferred("chat.startup");
      },
    );
  });
});
