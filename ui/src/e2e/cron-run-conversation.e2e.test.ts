import type { BrowserContextOptions, Page } from "playwright";
import { expect, it } from "vitest";
import { buildControlUiSessionPath } from "../../../packages/session-url-contract/src/index.ts";
import { prepareChatHistoryFixture } from "../test-helpers/chat-activity-fixtures.ts";
import { installMockGateway, waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import { cronListResponseFixture } from "../test-helpers/cron.ts";
import { historyNow, historyRuns, installHistoryGateway } from "./activity-history.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  cronJob,
  cronList,
  cronRuns,
  cronSidebarFeatureMethods,
  singleJobRunHistoryResponses,
} from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI automation run conversations",
  startServerBeforeBrowser: true,
});

const contextOptions: BrowserContextOptions = {
  locale: "en-US",
  serviceWorkers: "block",
  viewport: { height: 900, width: 1_280 },
};

const RAW_NOT_FOUND =
  "cron job not found: gone-brief. List automations and retry with a current job id. For cross-session management, use a fresh authenticated configured channel owner or Control UI administrator turn or the Automations page.";
const notFound = {
  __mockError: {
    code: "INVALID_REQUEST",
    message: RAW_NOT_FOUND,
    details: { code: "CRON_JOB_NOT_FOUND", jobId: "gone-brief" },
  },
};

const watcher = cronJob("hourly-watcher", "Hourly watcher", {
  sessionTarget: "isolated",
  payload: { kind: "agentTurn", message: "Check the feed" },
  resultConversation: true,
});
const failedRun = {
  ts: 2_000_000,
  jobId: watcher.id,
  action: "finished" as const,
  status: "error" as const,
  runId: "run-3",
  runAtMs: 1_990_000,
  error: "the feed parser rejected the page",
  summary: "Fetched the feed. The parser stopped at line 3.",
};
const failureKey = "agent:main:dashboard:automation-result-7d3c1a20-5b6e-4f1a-9c2d-8e4b6a1f0c39";
const failureText =
  "**Status:** Error\n\n**Error:**\n```text\nthe feed parser rejected the page\n```\n\nFetched the feed. The parser stopped at line 3.";

function failureConversation() {
  return {
    sessions: [
      { key: "agent:main:main" },
      {
        key: failureKey,
        kind: "direct",
        displayName: "Hourly watcher failed, Mon Dec 28",
        createdAt: 2_000_000,
        updatedAt: 2_000_000,
        createdVia: "cron",
        automationResult: { jobId: watcher.id, runId: "run-3", title: "Hourly watcher" },
      },
    ],
    history: prepareChatHistoryFixture([
      {
        role: "assistant",
        content: [{ type: "text", text: failureText }],
        api: "openclaw-transcript",
        provider: "openclaw",
        model: "automation-result",
        openclawAutomation: {
          kind: "cron",
          jobId: watcher.id,
          runId: "run-3",
          title: "Hourly watcher",
        },
        timestamp: 2_000_000,
      },
    ]),
  };
}

async function expectFailureConversation(page: Page) {
  const thread = page.locator(".chat-thread");
  await thread.getByText("the feed parser rejected the page").waitFor();
  const from = thread.locator("[data-automation-result-from]");
  await from.waitFor();
  expect(await from.getByRole("link", { name: "Hourly watcher" }).getAttribute("href")).toContain(
    "job=hourly-watcher&run=run-3",
  );
}

suite.define(() => {
  it("opens a failed run from its history as a conversation", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const conversation = failureConversation();
      const gateway = await installMockGateway(page, {
        featureMethods: cronSidebarFeatureMethods,
        sessions: conversation.sessions,
        methodResponses: {
          ...singleJobRunHistoryResponses(watcher, [failedRun], "run-conversation-fixture"),
          "cron.runs.openConversation": { agentId: "main", sessionKey: failureKey, created: true },
          "chat.history": conversation.history,
        },
      });
      await page.goto(`${suite.server.baseUrl}cron?job=hourly-watcher&run=run-3`);
      const action = page.locator('[data-run-conversation="run-3"]');
      await action.waitFor();
      expect(await action.textContent()).toContain("Open in a conversation");
      await action.click();
      const request = await gateway.waitForRequest("cron.runs.openConversation");
      expect(request.params).toEqual({ id: "hourly-watcher", runId: "run-3" });
      await expectFailureConversation(page);
    });
  });

  it("opens a failure notification's conversation, seeded with what failed", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const conversation = failureConversation();
      await installMockGateway(page, {
        sessions: conversation.sessions,
        methodResponses: { "chat.history": conversation.history },
      });
      const path = buildControlUiSessionPath({
        namespace: "chat",
        sessionKey: failureKey,
        exactKey: true,
      });
      await page.goto(`${suite.server.baseUrl}${path!.slice(1)}`);
      await expectFailureConversation(page);
      await page
        .locator(".chat-thread")
        .getByText("Fetched the feed. The parser stopped at line 3.")
        .waitFor();
    });
  });

  it("offers Activity's run rows the same action", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      await page.clock.setFixedTime(new Date(historyNow));
      const gateway = await installHistoryGateway(page);
      await page.goto(`${suite.server.baseUrl}activity?view=history`);
      await waitForControlUiRoute(page, { routeId: "activity", search: "?view=history" });
      await gateway.setMethodResponse("cron.runs.openConversation", {
        agentId: "main",
        sessionKey: failureKey,
        created: true,
      });
      const withResult = historyRuns.find((entry) => entry.status === "ok" && entry.summary)!;
      const action = page.locator(`[data-run-conversation="${withResult.runId}"]`);
      await action.waitFor();
      await action.click();
      const request = await gateway.waitForRequest("cron.runs.openConversation");
      expect(request.params).toEqual({ id: withResult.jobId, runId: withResult.runId });
      const noChange = historyRuns.find((entry) => entry.result?.outcome === "no_change")!;
      expect(await page.locator(`[data-run-conversation="${noChange.runId}"]`).count()).toBe(0);
    });
  });

  it("says a removed automation was removed, with its recorded run, never the Gateway's text", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      await installMockGateway(page, {
        featureMethods: cronSidebarFeatureMethods,
        methodResponses: {
          "cron.list": cronListResponseFixture(cronList([], "removed-fixture")),
          "cron.status": { enabled: true, triggersEnabled: true, jobs: 0 },
          "cron.get": notFound,
          "cron.runs.openConversation": notFound,
          "cron.runs": cronRuns([
            {
              ts: 3_000_000,
              jobId: "gone-brief",
              action: "finished",
              status: "ok",
              runId: "run-7",
              runAtMs: 2_990_000,
              summary: "Two meetings today. Dentist at four.",
            },
          ]),
        },
      });
      await page.goto(`${suite.server.baseUrl}cron?job=gone-brief&run=run-7`);
      const removed = page.locator('[data-test-id="cron-removed"]');
      await removed.getByText("This automation was removed").waitFor();
      await removed.getByText("Two meetings today. Dentist at four.").first().waitFor();
      expect(await page.getByText("List automations and retry", { exact: false }).count()).toBe(0);
      expect(await page.getByText("cron job not found", { exact: false }).count()).toBe(0);
    });
  });

  it("opens a removed automation's run conversation when it has one", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const conversation = failureConversation();
      await installMockGateway(page, {
        featureMethods: cronSidebarFeatureMethods,
        sessions: conversation.sessions,
        methodResponses: {
          "cron.list": cronListResponseFixture(cronList([], "removed-conversation-fixture")),
          "cron.status": { enabled: true, triggersEnabled: true, jobs: 0 },
          "cron.get": notFound,
          "cron.runs.openConversation": { agentId: "main", sessionKey: failureKey, created: false },
          "chat.history": conversation.history,
        },
      });
      await page.goto(`${suite.server.baseUrl}cron?job=gone-brief&run=run-3`);
      await expectFailureConversation(page);
    });
  });
});
