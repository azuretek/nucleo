import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { withoutAutomationResultItems } from "../../../src/cron/automation-result-items.ts";
import type { CronRunLogEntry } from "../api/types.ts";
import { waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import { historyNow, installHistoryGateway } from "./activity-history.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { cronJob, waitForAutomationRunHistory } from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI automation run history without result item blocks",
  startServerBeforeBrowser: true,
});

const list = "Shopping list for Saturday\n\n- Oat milk (2 cartons)\n- Bread\n- Apples";
const block =
  "```openclaw-items\n" +
  JSON.stringify({
    items: [
      { key: "milk", line: "- Oat milk (2 cartons)", title: "Buy oat milk" },
      { key: "bread", line: "- Bread", title: "Buy bread" },
    ],
  }) +
  "\n```";
const job = cronJob("saturday-shopping", "saturday-shopping", {
  displayName: "Shopping list",
  sessionTarget: "isolated",
  payload: { kind: "command", argv: ["scripts/shopping-list.sh"] },
  state: { lastRunStatus: "ok", lastRunAtMs: historyNow - 2 * 3_600_000 },
});
const recorded: CronRunLogEntry = {
  ts: historyNow - 2 * 3_600_000,
  runAtMs: historyNow - 2 * 3_600_000 - 4_000,
  jobId: job.id,
  jobName: "Shopping list",
  action: "finished",
  status: "ok",
  runId: "cron-request.3c9a7d2e-1f4b-4e8a-b6d0-7a2c5e9f1b3d",
  summary: list + "\n\n" + block,
  durationMs: 4_000,
};
// The entry as the Gateway answers cron.runs: its display projection of the stored record.
const shown = withoutAutomationResultItems(recorded);

const contextOptions = (width: number) => ({
  locale: "en-US",
  timezoneId: "UTC",
  serviceWorkers: "block" as const,
  viewport: { width, height: width > 600 ? 900 : 844 },
});

async function capture(page: Page, name: string) {
  if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
    await writeFile(
      path.join(suite.artifactDir, name + ".png"),
      await page.screenshot({ animations: "disabled" }),
    );
  }
}

async function expectListOnly(text: () => Promise<string | null>) {
  await expect.poll(async () => (await text()) ?? "").toContain("Oat milk (2 cartons)");
  const read = (await text()) ?? "";
  expect(read).toContain("Apples");
  expect(read).not.toContain("openclaw-items");
  expect(read).not.toContain('"items"');
}

suite.define(() => {
  it.each([1320, 390])(
    "shows run history, a run and Activity without the block at %ipx",
    async (width) => {
      expect(shown.summary).toBe(list);
      await suite.withPage(contextOptions(width), async ({ page }) => {
        await page.clock.setFixedTime(new Date(historyNow));
        const gateway = await installHistoryGateway(page, { jobs: [job], runs: [shown] });

        // Activity: the run's row in History.
        await page.goto(suite.server.baseUrl + "activity?view=history");
        await waitForControlUiRoute(page, { routeId: "activity", search: "?view=history" });
        const recap = page.locator("openclaw-activity-page [data-history-run-summary]").first();
        await recap.waitFor({ state: "visible" });
        await expectListOnly(() => recap.textContent());
        await capture(page, "activity-" + width);

        // Automations, Activity tab: every automation's runs.
        await page.goto(suite.server.baseUrl + "cron?activity");
        const all = await waitForAutomationRunHistory(page, gateway, "all", job.id);
        await expectListOnly(() =>
          all.runs.first().locator(".cron-run-entry__summary").textContent(),
        );

        // The automation's run history row, then the run opened.
        await page.goto(suite.server.baseUrl + "cron?job=" + encodeURIComponent(job.id));
        const { runs } = await waitForAutomationRunHistory(page, gateway, "job", job.id);
        const run = runs.first();
        await expectListOnly(() => run.locator(".cron-run-entry__summary").textContent());
        await capture(page, "history-" + width);
        await run.locator(".cron-run-entry__header").click();
        const detail = run.locator(".cron-run-entry__summary.chat-text");
        await detail.waitFor({ state: "visible" });
        await expectListOnly(() => detail.textContent());
        expect(await detail.locator("pre, code").count()).toBe(0);
        await run.scrollIntoViewIfNeeded();
        await capture(page, "detail-" + width);
      });
    },
  );
});
