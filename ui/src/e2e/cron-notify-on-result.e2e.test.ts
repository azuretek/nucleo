import type { BrowserContextOptions, Page } from "playwright";
import { expect, it } from "vitest";
import type { CronJob } from "../api/types.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { cronListResponseFixture } from "../test-helpers/cron.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  cronJob,
  cronList,
  cronSidebarFeatureMethods,
  editAutomation,
} from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI automation result notification switch",
  startServerBeforeBrowser: true,
});

const contextOptions: BrowserContextOptions = {
  locale: "en-US",
  serviceWorkers: "block",
  viewport: { height: 900, width: 1_280 },
};

const NOTIFY = "Notify me when it has a result";

const briefing: CronJob = {
  ...cronJob("morning-brief", "Morning brief", {
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Summarize the morning headlines" },
  }),
  configRevision: "config-revision-morning-brief",
  notifyOnResult: true,
};

function installGateway(page: Page, jobs: CronJob[], responses: Record<string, unknown> = {}) {
  return installMockGateway(page, {
    featureMethods: cronSidebarFeatureMethods,
    methodResponses: {
      "cron.list": cronListResponseFixture(cronList(jobs, "notify-on-result-fixture")),
      "cron.runs": {
        entries: [],
        total: 0,
        offset: 0,
        limit: 50,
        hasMore: false,
        nextOffset: null,
      },
      "cron.status": { enabled: true, jobs: jobs.length, nextWakeAtMs: null },
      ...responses,
    },
  });
}

/** The switch in the editor's Advanced, Results section, once Advanced is open. */
async function openNotifySwitch(page: Page) {
  await page.locator("details.cron-advanced > summary").click();
  const results = page
    .locator("details.cron-advanced section.settings-section")
    .filter({ has: page.getByRole("heading", { name: "Results", exact: true }) });
  const toggle = results.getByRole("switch", { name: NOTIFY });
  await toggle.waitFor();
  return { toggle, title: results.getByText(NOTIFY, { exact: true }) };
}

suite.define(() => {
  it("opts a new automation in to result notifications from Advanced, Results", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const gateway = await installGateway(page, [], { "cron.add": { id: "created-brief" } });
      await page.goto(`${suite.server.baseUrl}cron`);
      await page
        .locator("#activity-watching-panel")
        .getByRole("link", { name: "New automation" })
        .click();
      await page.locator("#cron-payload-text").fill("Summarize the morning headlines");
      const { toggle, title } = await openNotifySwitch(page);
      expect(await toggle.isChecked()).toBe(false);
      await title.click();
      await expect.poll(() => toggle.isChecked()).toBe(true);
      await page.locator('[data-test-id="cron-submit"]').click();

      const add = await gateway.waitForRequest("cron.add");
      expect(add.params).toMatchObject({ notifyOnResult: true });
    });
  });

  it("shows a saved opt-in and clears it when the switch is turned off", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const gateway = await installGateway(page, [briefing], {
        "cron.get": briefing,
        "cron.update": { id: briefing.id },
      });
      await page.goto(`${suite.server.baseUrl}cron`);
      await editAutomation(page, briefing.id);
      const { toggle, title } = await openNotifySwitch(page);
      expect(await toggle.isChecked()).toBe(true);
      await title.click();
      await expect.poll(() => toggle.isChecked()).toBe(false);
      await page.locator('[data-test-id="cron-submit"]').click();

      const update = await gateway.waitForRequest("cron.update");
      expect(update.params).toMatchObject({ id: briefing.id, patch: { notifyOnResult: null } });
    });
  });
});
