import type { BrowserContextOptions, Page } from "playwright";
import { expect, it } from "vitest";
import type { CronJob } from "../api/types.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { cronListResponseFixture } from "../test-helpers/cron.ts";
import { pickerValue, selectPickerValue } from "../test-helpers/select-picker-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  cronJob,
  cronList,
  cronSidebarFeatureMethods,
  editAutomation,
} from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI automation failure notification threshold",
  startServerBeforeBrowser: true,
});

const contextOptions: BrowserContextOptions = {
  locale: "en-US",
  serviceWorkers: "block",
  viewport: { height: 900, width: 1_280 },
};

const AFTER = "Notify me after this many failed runs in a row";

const watcher: CronJob = {
  ...cronJob("hourly-watcher", "Hourly watcher", {
    sessionTarget: "isolated",
    wakeMode: "now",
    schedule: { kind: "every", everyMs: 3_600_000 },
    payload: { kind: "agentTurn", message: "Check the feed for new posts" },
  }),
  configRevision: "config-revision-hourly-watcher",
  failureAlert: false,
};

function installGateway(page: Page, job: CronJob) {
  return installMockGateway(page, {
    featureMethods: cronSidebarFeatureMethods,
    methodResponses: {
      "cron.list": cronListResponseFixture(cronList([job], "failure-threshold-fixture")),
      "cron.runs": {
        entries: [],
        total: 0,
        offset: 0,
        limit: 50,
        hasMore: false,
        nextOffset: null,
      },
      "cron.status": { enabled: true, jobs: 1, nextWakeAtMs: null },
      "cron.get": job,
      "cron.update": { id: job.id },
    },
  });
}

async function openFailureAlerts(page: Page) {
  await page.locator("details.cron-advanced > summary").click();
  const section = page
    .locator("details.cron-advanced section.settings-section")
    .filter({ has: page.getByRole("heading", { name: "Failure alerts", exact: true }) });
  await section.waitFor();
  return { section, mode: section.locator("openclaw-select-picker:has(#cron-failure-alert-mode)") };
}

suite.define(() => {
  it("notifies after two failed runs in a row, on every device, without a chat alert", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const gateway = await installGateway(page, watcher);
      await page.goto(`${suite.server.baseUrl}cron`);
      await editAutomation(page, watcher.id);
      const { section, mode } = await openFailureAlerts(page);
      expect(await pickerValue(mode)).toBe("disabled");

      await selectPickerValue(mode, "notify");
      await section.getByLabel(AFTER).fill("2");
      await section.getByLabel("Time between alerts (seconds)").fill("600");
      expect(await section.locator("#cron-failure-alert-to").count()).toBe(0);
      await page.locator('[data-test-id="cron-submit"]').click();

      const update = await gateway.waitForRequest("cron.update");
      expect(update.params).toMatchObject({
        id: watcher.id,
        patch: { failureAlert: { after: 2, cooldownMs: 600_000, notificationsOnly: true } },
      });
    });
  });

  it("shows a saved notifications-only threshold", async () => {
    await suite.withPage(contextOptions, async ({ page }) => {
      const saved = { ...watcher, failureAlert: { after: 3, notificationsOnly: true } };
      await installGateway(page, saved);
      await page.goto(`${suite.server.baseUrl}cron`);
      await editAutomation(page, saved.id);
      const { section, mode } = await openFailureAlerts(page);
      expect(await pickerValue(mode)).toBe("notify");
      expect(await section.getByLabel(AFTER).inputValue()).toBe("3");
    });
  });
});
