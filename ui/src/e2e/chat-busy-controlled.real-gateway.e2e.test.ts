// Release-only browser proof: real Gateway admission/persistence, synthetic pre-provider capacity failure.
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import {
  createGatewaySuiteHarness,
  gatewayReplyMock,
  installGatewayTestHooks,
  prepareGatewayReplyRuntimeForTest,
  testState,
  writeSessionStore,
} from "../../../src/gateway/test-helpers.js";
import { WorkerTaskError } from "../../../src/infra/worker-task-error.js";
import { WORKER_BUSY_SUMMARY } from "../../../src/sessions/session-run-error-presentation.js";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import {
  waitForControlUiGatewayReady,
  waitForControlUiChatSettled,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

installGatewayTestHooks({ scope: "suite" });
let gateway: Awaited<ReturnType<typeof createGatewaySuiteHarness>>;
const suite = createControlUiE2eSuite({
  name: "Busy turn controlled Gateway",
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
suite.define(() => {
  it("retains a busy turn on reload, retries once, and withdraws a second turn on Cancel", async () => {
    const artifactDir = createControlUiE2eArtifactDir("busy-controlled");
    const key = "agent:main:busy-proof";
    testState.sessionStorePath = path.join(
      process.env.OPENCLAW_STATE_DIR!,
      "agents/main/sessions/sessions.json",
    );
    await writeSessionStore({
      entries: { [key]: { sessionId: "busy-proof-session", updatedAt: Date.now() } },
    });
    await prepareGatewayReplyRuntimeForTest({ force: true });
    gatewayReplyMock.mockImplementationOnce(async () => {
      throw new WorkerTaskError("worker task capacity reached", "overloaded", {
        pool: "PRIVATE_POOL",
        queuedMs: 12,
        runMs: 0,
      });
    });
    gatewayReplyMock.mockImplementationOnce(async () => ({
      text: "The saved turn was retried successfully.",
    }));
    gatewayReplyMock.mockImplementationOnce(async () => {
      throw new WorkerTaskError("worker task capacity reached", "overloaded", {
        pool: "PRIVATE_POOL",
        queuedMs: 12,
        runMs: 0,
      });
    });
    const frames: Array<{ method?: string; params?: Record<string, unknown> }> = [];
    let completed = false;
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        await page.addInitScript(() =>
          localStorage.setItem(
            "openclaw:control-ui:community-invite",
            JSON.stringify({ dismissedAtMs: 1770000000000 }),
          ),
        );
        page.on("websocket", (socket) =>
          socket.on("framesent", (frame) => {
            try {
              const value = JSON.parse(String(frame.payload));
              if (value.type === "req") {
                frames.push(value);
              }
            } catch {}
          }),
        );
        const shot = (name: string) =>
          page.screenshot({ path: path.join(artifactDir, name + ".png") });
        await page.goto(suite.server.baseUrl + "chat/main/busy-proof");
        await waitForControlUiGatewayReady(page);
        const composer = page.locator("textarea:visible").first();
        await composer.fill("Please run this saved turn.");
        await composer.press("Enter");
        const actions = page.locator("[data-failed-turn]");
        try {
          await page.getByText(WORKER_BUSY_SUMMARY, { exact: true }).first().waitFor();
        } catch (error) {
          await shot("00-busy-presentation-failed");
          throw error;
        }
        await actions.getByRole("button", { name: "Retry", exact: true }).waitFor();
        await actions.getByRole("button", { name: "Cancel", exact: true }).waitFor();
        expect(await page.locator("body").textContent()).not.toMatch(
          /WorkerTaskError|PRIVATE_POOL|queued 12/,
        );
        await shot("01-busy");
        await page.reload();
        await actions.getByRole("button", { name: "Retry", exact: true }).waitFor();
        await shot("02-busy-reloaded");
        expect(gatewayReplyMock).toHaveBeenCalledTimes(1);
        const failedRunId = await actions.getAttribute("data-failed-turn");
        await actions.getByRole("button", { name: "Retry", exact: true }).click();
        await expect.poll(() => gatewayReplyMock.mock.calls.length).toBe(2);
        await expect.poll(() => actions.count()).toBe(0);
        await page
          .getByText("The saved turn was retried successfully.", { exact: true })
          .first()
          .waitFor();
        await shot("03-retried");
        await page.reload();
        await waitForControlUiGatewayReady(page);
        await page
          .getByText("The saved turn was retried successfully.", { exact: true })
          .first()
          .waitFor();
        expect(await actions.count()).toBe(0);
        expect(gatewayReplyMock).toHaveBeenCalledTimes(2);
        const retrySend = frames.filter((f) => f.method === "chat.send")[1];
        expect(retrySend?.params?.idempotencyKey).toBe(failedRunId + ":retry");
        await shot("03b-retried-reloaded");
        expect(frames.filter((f) => f.method === "chat.send")).toHaveLength(2);
        expect(
          frames.filter((f) => f.method === "chat.failedTurn" && f.params?.action === "retry"),
        ).toHaveLength(1);
        await waitForControlUiChatSettled(page);
        await composer.fill("Cancel this busy turn instead.");
        await composer.press("Enter");
        await actions.getByRole("button", { name: "Cancel", exact: true }).waitFor();
        await shot("04-second-busy");
        await actions.getByRole("button", { name: "Cancel", exact: true }).click();
        await page
          .getByText("This message was cancelled and will not run.", { exact: true })
          .first()
          .waitFor();
        await expect.poll(() => actions.count()).toBe(0);
        expect(await page.locator(".chat-error").count()).toBe(0);
        await shot("05-cancelled");
        await page.reload();
        await page
          .getByText("This message was cancelled and will not run.", { exact: true })
          .first()
          .waitFor();
        expect(await actions.count()).toBe(0);
        expect(gatewayReplyMock).toHaveBeenCalledTimes(3);
        expect(frames.filter((f) => f.method === "chat.send")).toHaveLength(3);
        expect(await page.locator(".chat-error").count()).toBe(0);
        await shot("06-cancelled-reloaded");
        await fs.writeFile(
          path.join(artifactDir, "proof.json"),
          JSON.stringify(
            {
              surface: "headless Chromium; native phone lock untested",
              injectedFailures: 2,
              dispatchAttempts: gatewayReplyMock.mock.calls.length,
              successfulSyntheticReplies: 1,
              providerRequests: 0,
              chatSends: frames.filter((f) => f.method === "chat.send").length,
              busyReloadRetained: true,
              retryReloadRetained: true,
              cancelReloadRetained: true,
            },
            null,
            2,
          ),
        );
        completed = true;
      },
      async ({ page }) => {
        if (!completed) {
          console.error(
            "[busy-controlled] dispatch diagnostic",
            JSON.stringify({
              dispatchAttempts: gatewayReplyMock.mock.calls.length,
              sends: frames
                .filter((frame) => frame.method === "chat.send")
                .map((frame) => ({
                  queueMode:
                    frame.params?.queueMode === "steer"
                      ? "steer"
                      : frame.params?.queueMode === "followup"
                        ? "followup"
                        : frame.params?.queueMode == null
                          ? "absent"
                          : "other",
                  expectedLeafPresent: typeof frame.params?.expectedLeafEntryId === "string",
                })),
              retries: frames.filter(
                (frame) => frame.method === "chat.failedTurn" && frame.params?.action === "retry",
              ).length,
              stopButtons: await page.locator(".chat-send-btn--stop").count(),
              failedTurnActions: await page.locator("[data-failed-turn]").count(),
            }),
          );
        }
      },
    );
  });
});
