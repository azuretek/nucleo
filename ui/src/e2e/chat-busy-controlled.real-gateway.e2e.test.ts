// Release-only browser proof: real Gateway admission/persistence, synthetic pre-provider capacity failure.
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { readSessionTranscriptModelContextAsync } from "../../../src/config/sessions/session-transcript-read-worker-runtime.js";
import {
  createGatewaySuiteHarness,
  gatewayReplyMock,
  installGatewayTestHooks,
  prepareGatewayReplyRuntimeForTest,
  testState,
  writeSessionStore,
} from "../../../src/gateway/test-helpers.js";
import { WorkerTaskError } from "../../../src/infra/worker-task-error.js";
import { WorkerTaskPool } from "../../../src/infra/worker-task-pool.js";
import { WORKER_BUSY_SUMMARY } from "../../../src/sessions/session-run-error-presentation.js";
import { createDeferred } from "../../../test/helpers/promise.js";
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

  it("starts a capacity-queued turn once, cancels queued work, and never replays a possibly executed turn", async () => {
    const artifactDir = createControlUiE2eArtifactDir("first-try-capacity");
    const key = "agent:main:first-try-proof";
    testState.sessionStorePath = path.join(
      process.env.OPENCLAW_STATE_DIR!,
      "agents/main/sessions/sessions.json",
    );
    await writeSessionStore({
      entries: { [key]: { sessionId: "first-try-proof", updatedAt: Date.now() } },
    });
    await prepareGatewayReplyRuntimeForTest({ force: true });
    let release = createDeferred();
    let occupied = createDeferred();
    let admitted = createDeferred();
    let reply = createDeferred();
    let held: Promise<unknown> | undefined;
    let snapshot: (() => ReturnType<WorkerTaskPool<unknown, unknown>["getSnapshot"]>) | undefined;
    let attempts = 0;
    let executions = 0;
    let possibleEffects = 0;
    const joinHeld = () => Promise.resolve(held);
    const descriptor: TypedPropertyDescriptor<WorkerTaskPool<unknown, unknown>["run"]> | undefined =
      Object.getOwnPropertyDescriptor(WorkerTaskPool.prototype, "run");
    const originalRun = descriptor?.value;
    if (!originalRun) {
      throw new Error("Context pool run implementation is unavailable");
    }
    const pressure = vi.spyOn(WorkerTaskPool.prototype, "run").mockImplementation(function (
      this: WorkerTaskPool<unknown, unknown>,
      input,
      options,
    ) {
      if (
        typeof input !== "object" ||
        input === null ||
        !("kind" in input) ||
        input.kind !== "model-context"
      ) {
        return originalRun.call(this, input, options);
      }
      snapshot = () => this.getSnapshot();
      if (!held) {
        // Occupy this actual context pool's single slot with bounded input preparation.
        // Both requests retain the real worker, database read, queue budget and abort signal.
        held = originalRun.call(
          this,
          async () => {
            occupied.resolve();
            await release.promise;
            return input;
          },
          { timeoutMs: 60_000, priority: "background" },
        );
        void held.catch(() => {});
      }
      const pending = originalRun.call(
        this,
        () => {
          executions += 1;
          return input;
        },
        options,
      );
      admitted.resolve();
      return pending;
    });
    gatewayReplyMock.mockImplementation(async (_context, options) => {
      attempts += 1;
      if (attempts === 3) {
        possibleEffects += 1;
        throw new Error("Synthetic response lost after an effect; outcome must be checked.");
      }
      await readSessionTranscriptModelContextAsync(
        {
          agentId: "main",
          sessionKey: key,
          sessionId: "first-try-proof",
          storePath: testState.sessionStorePath!,
        },
        undefined,
        options?.abortSignal,
      );
      await reply.promise;
      return { text: "This capacity-queued turn completed on its first attempt." };
    });
    try {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width: 390, height: 844 } },
        async ({ page }) => {
          await page.goto(suite.server.baseUrl + "chat/main/first-try-proof");
          await waitForControlUiGatewayReady(page);
          const composer = page.locator("textarea:visible").first();
          const working = page.locator(".chat-working-indicator").first();
          await composer.fill("Start this once when context capacity is free.");
          await composer.press("Enter");
          await occupied.promise;
          await admitted.promise;
          expect(snapshot?.()).toMatchObject({ pendingTasks: 2 });
          await working.waitFor();
          expect(attempts).toBe(1);
          expect(executions).toBe(0);
          expect(await page.locator("[data-failed-turn]").count()).toBe(0);
          await page.screenshot({ path: path.join(artifactDir, "01-capacity-queued.png") });
          await page.reload();
          await waitForControlUiGatewayReady(page);
          await working.waitFor();
          expect(attempts).toBe(1);
          release.resolve();
          await joinHeld();
          await expect.poll(() => executions).toBe(1);
          await working.waitFor();
          await page.screenshot({ path: path.join(artifactDir, "02-started-first-try.png") });
          reply.resolve();
          await page
            .getByText("This capacity-queued turn completed on its first attempt.", { exact: true })
            .first()
            .waitFor();
          await waitForControlUiChatSettled(page);
          expect(attempts).toBe(1);
          expect(executions).toBe(1);
          held = undefined;
          release = createDeferred();
          occupied = createDeferred();
          admitted = createDeferred();
          reply = createDeferred();
          await composer.fill("Cancel this while context capacity is occupied.");
          await composer.press("Enter");
          await occupied.promise;
          await admitted.promise;
          await working.waitFor();
          expect(snapshot?.()).toMatchObject({ pendingTasks: 2 });
          await page.locator(".chat-send-btn--stop").click();
          await waitForControlUiChatSettled(page);
          await expect.poll(() => snapshot?.().pendingTasks).toBe(1);
          release.resolve();
          await joinHeld();
          reply.resolve();
          await expect.poll(() => snapshot?.().pendingTasks).toBe(0);
          expect(attempts).toBe(2);
          expect(executions).toBe(1);
          await page.reload();
          await waitForControlUiGatewayReady(page);
          expect(attempts).toBe(2);
          await page.screenshot({ path: path.join(artifactDir, "03-queued-cancelled.png") });
          await composer.fill("Record a possible effect, then lose the response.");
          await composer.press("Enter");
          await expect.poll(() => possibleEffects).toBe(1);
          await waitForControlUiChatSettled(page);
          expect(await page.locator("[data-failed-turn]").count()).toBe(0);
          await page.reload();
          await waitForControlUiGatewayReady(page);
          expect(attempts).toBe(3);
          expect(possibleEffects).toBe(1);
          expect(await page.locator("[data-failed-turn]").count()).toBe(0);
          await page.screenshot({
            path: path.join(artifactDir, "04-possible-execution-not-replayed.png"),
          });
          await fs.writeFile(
            path.join(artifactDir, "proof.json"),
            JSON.stringify(
              {
                attempts,
                executions,
                possibleEffects,
                firstTry: true,
                queuedCancellationExecuted: false,
                nativeContextPool: true,
                providerRequests: 0,
              },
              null,
              2,
            ),
          );
        },
      );
    } finally {
      release.resolve();
      reply.resolve();
      await held?.catch(() => {});
      pressure.mockRestore();
      gatewayReplyMock.mockReset();
    }
  });
});
