import type { BrowserContextOptions, Page } from "playwright";
import { expect, it } from "vitest";
import { buildControlUiSessionPath } from "../../../packages/session-url-contract/src/index.ts";
import { prepareChatHistoryFixture } from "../test-helpers/chat-activity-fixtures.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { cronListResponseFixture } from "../test-helpers/cron.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { cronList, cronSidebarFeatureMethods } from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI automation result conversations",
  startServerBeforeBrowser: true,
});

const contextOptions: BrowserContextOptions = {
  locale: "en-US",
  serviceWorkers: "block",
  viewport: { height: 900, width: 1_280 },
};

const SWITCH = "Open each result as a conversation";
const latestKey = "agent:main:dashboard:automation-result-0b6f2a64-1c1d-4e0a-9a51-6c8d1f3e2b70";
const earlierKey = "agent:main:dashboard:automation-result-5d0c9e1a-2f4b-4a7c-8e3d-9b1a2c3d4e5f";
const brief = { jobId: "morning-brief", title: "Morning brief" };
const resultText = "Three meetings today. Lunch with Pat at noon.";

function resultRow(key: string, runId: string, title: string, createdAt: number) {
  return {
    key,
    kind: "direct",
    displayName: title,
    createdAt,
    updatedAt: createdAt,
    createdVia: "cron",
    automationResult: { ...brief, runId },
  };
}

async function openResultsSwitch(page: Page) {
  await page.locator("details.cron-advanced > summary").click();
  const results = page
    .locator("details.cron-advanced section.settings-section")
    .filter({ has: page.getByRole("heading", { name: "Results", exact: true }) });
  const toggle = results.getByRole("switch", { name: SWITCH });
  await toggle.waitFor();
  return { toggle, title: results.getByText(SWITCH, { exact: true }) };
}

suite.define(() => {
  it("opts a new automation in to result conversations from Advanced, Results", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: cronSidebarFeatureMethods,
        methodResponses: {
          "cron.list": cronListResponseFixture(cronList([], "result-conversation-fixture")),
          "cron.runs": {
            entries: [],
            total: 0,
            offset: 0,
            limit: 50,
            hasMore: false,
            nextOffset: null,
          },
          "cron.status": { enabled: true, jobs: 0, nextWakeAtMs: null },
          "cron.add": { id: "created-brief" },
        },
      });
      await page.goto(`${suite.server.baseUrl}cron`);
      await page
        .locator("#activity-watching-panel")
        .getByRole("link", { name: "New automation" })
        .click();
      await page.locator("#cron-payload-text").fill("Summarize the morning headlines");
      const { toggle, title } = await openResultsSwitch(page);
      expect(await toggle.isChecked()).toBe(false);
      await title.click();
      await expect.poll(() => toggle.isChecked()).toBe(true);
      await page.locator('[data-test-id="cron-submit"]').click();
      const add = await gateway.waitForRequest("cron.add");
      expect(add.params).toMatchObject({ resultConversation: true });
    });
  });

  it("opens a finished run's conversation from its notification, under its automation", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      await installMockGateway(page, {
        sessions: [
          { key: "agent:main:main" },
          resultRow(latestKey, "run-9", "Morning brief, Sun Dec 27", 2_000_000),
          resultRow(earlierKey, "run-8", "Morning brief, Sat Dec 26", 1_000_000),
          {
            key: "agent:main:dashboard:ordinary",
            displayName: "Trip planning",
            updatedAt: 1_500_000,
          },
        ],
        methodResponses: {
          "chat.history": prepareChatHistoryFixture([
            {
              role: "assistant",
              content: [{ type: "text", text: resultText }],
              api: "openclaw-transcript",
              provider: "openclaw",
              model: "automation-result",
              openclawAutomation: {
                kind: "cron",
                jobId: brief.jobId,
                runId: "run-9",
                title: brief.title,
              },
              timestamp: 2_000_000,
            },
          ]),
        },
      });
      // The path a notification for the run opens, built as the Gateway builds it.
      const path = buildControlUiSessionPath({
        namespace: "chat",
        sessionKey: latestKey,
        exactKey: true,
      });
      expect(path).toBeTruthy();
      await page.goto(`${suite.server.baseUrl}${path!.slice(1)}`);
      const thread = page.locator(".chat-thread");
      await thread.getByText(resultText, { exact: true }).waitFor();
      const from = thread.locator("[data-automation-result-from]");
      await from.waitFor();
      expect(await from.textContent()).toContain("From");
      expect(await from.getByRole("link", { name: brief.title }).getAttribute("href")).toContain(
        "job=morning-brief&run=run-9",
      );

      const group = page.locator('[data-session-section="automation:morning-brief"]');
      await group.waitFor();
      await group.getByText("Morning brief, Sun Dec 27").waitFor();
      expect(await group.getByText("Morning brief, Sat Dec 26").count()).toBe(0);
      await group.getByRole("button", { name: "Earlier" }).click();
      await group.getByText("Morning brief, Sat Dec 26").waitFor();
      const otherSessions = page.locator('[data-session-section="ungrouped"]');
      expect(await otherSessions.getByText("Morning brief, Sun Dec 27").count()).toBe(0);
    });
  });
});
