import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import { expectCount } from "./activity-assertions.test-support.ts";
import {
  historyApproval,
  historyKeys,
  historyNow,
  historyRuns,
  installHistoryGateway,
} from "./activity-history.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { waitForAutomationRunHistory } from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Activity History mocked Gateway E2E" });

const runKey = (index: number) => {
  const entry = historyRuns[index]!;
  return `run:${entry.jobId}:${entry.runId}`;
};

async function timeline(page: Page) {
  return page
    .locator("openclaw-activity-page")
    .locator("[data-activity-session], [data-history-run]")
    .evaluateAll((links) =>
      links.map(
        (link) =>
          link.getAttribute("data-activity-session") ?? link.getAttribute("data-history-run") ?? "",
      ),
    );
}

const row = (page: Page, key: string) =>
  page
    .locator("openclaw-activity-page .activity-feed__session-row")
    .filter({ has: page.locator(`[data-activity-session="${key}"], [data-history-run="${key}"]`) });

async function openHistory(
  page: Page,
  search = "?view=history",
  options: Parameters<typeof installHistoryGateway>[1] = {},
) {
  await page.clock.setFixedTime(new Date(historyNow));
  const gateway = await installHistoryGateway(page, options);
  await page.goto(`${suite.server.baseUrl}activity${search}`);
  await waitForControlUiRoute(page, { routeId: "activity", search });
  await gateway.emitGatewayEvent("exec.approval.requested", historyApproval);
  return gateway;
}

const hour = 3_600_000;

const desktop = {
  viewport: { width: 1320, height: 1000 },
  locale: "en-US",
  timezoneId: "UTC",
  serviceWorkers: "block" as const,
};

suite.define(() => {
  it("lists conversations and background runs in one newest-first timeline", async () => {
    await suite.withPage(desktop, async ({ page }) => {
      const gateway = await openHistory(page);
      await expectCount(page.locator("[data-history-run]")).toBe(historyRuns.length);
      expect(await timeline(page)).toEqual([
        historyKeys.roof,
        runKey(0),
        runKey(1),
        runKey(2),
        historyKeys.camping,
        runKey(3),
        historyKeys.forms,
      ]);
      const roof = row(page, historyKeys.roof);
      expect(await roof.locator("[data-history-source]").textContent()).toBe("Conversation");
      await expect
        .poll(() => roof.locator("[data-history-outcome]").textContent())
        .toBe("Needs you");
      await expect
        .poll(() => row(page, historyKeys.camping).locator("[data-history-outcome]").textContent())
        .toBe("Needs you");
      expect(
        await row(page, historyKeys.forms).locator("[data-history-outcome]").textContent(),
      ).toBe("Done");
      const bill = row(page, runKey(0));
      await expect
        .poll(() => bill.locator(".activity-feed__session-title").textContent())
        .toBe("The electric bill going up");
      expect(await bill.locator("[data-history-source]").textContent()).toBe("Watch");
      expect(await bill.locator("[data-history-outcome]").textContent()).toBe("Failed");
      expect(await bill.locator(".activity-feed__recap-text").textContent()).toBe(
        "Sign-in rejected for the third time; paused itself.",
      );
      const brief = row(page, runKey(1));
      expect(await brief.locator(".activity-feed__session-title").textContent()).toBe(
        "Your day, every morning",
      );
      expect(await brief.locator("[data-history-source]").textContent()).toBe("Scheduled");
      expect(await brief.locator("[data-history-outcome]").textContent()).toBe("Done");
      expect(await row(page, runKey(2)).locator("[data-history-outcome]").textContent()).toBe(
        "No change",
      );
      const ended = row(page, runKey(3));
      expect(await ended.locator(".activity-feed__session-title").textContent()).toBe(
        "Dentist reminder",
      );
      expect(await ended.locator("[data-history-source]").textContent()).toBe("Background run");
      const days = await page
        .locator("openclaw-activity-page .activity-feed__day > h3")
        .allTextContents();
      expect(days.map((day) => day.trim().toLowerCase())).toEqual(["today", "yesterday"]);
      const stats = page.locator(".activity-pulse__stats");
      expect(await stats.locator('[data-pulse-stat="sessions"]').textContent()).toBe("3 sessions");
      expect(await stats.locator('[data-pulse-stat="runs"]').textContent()).toBe(
        "4 background runs",
      );

      const runs = await gateway.getRequests("cron.runs");
      expect(runs).toHaveLength(1);
      expect(runs[0]?.params).toMatchObject({
        view: "summary",
        scope: "all",
        limit: 50,
        offset: 0,
        sortDir: "desc",
      });
      expect(runs[0]?.params).toMatchObject({ sinceMs: historyNow - 7 * 24 * hour });
      expect(runs[0]?.params).not.toHaveProperty("untilMs");
      expect(runs[0]?.params).not.toHaveProperty("query");
      const sessions = await gateway.getRequests("sessions.list", { includeActivitySummary: true });
      expect(sessions.at(-1)?.params).toMatchObject({ excludeCron: true });
    });
  });

  it("filters to background runs or conversations and searches both", async () => {
    await suite.withPage(desktop, async ({ page }) => {
      const gateway = await openHistory(page);
      await expectCount(page.locator("[data-history-run]")).toBe(historyRuns.length);
      const chips = page.locator(".activity-feed__kind-filter");
      await chips.getByRole("button", { name: "Background runs" }).click();
      await expect.poll(() => new URL(page.url()).search).toBe("?kind=runs");
      await expect.poll(() => timeline(page)).toEqual([runKey(0), runKey(1), runKey(2), runKey(3)]);
      expect(await page.locator(".activity-pulse__heading strong").textContent()).toBe(
        "Background runs",
      );
      expect(await page.locator('[data-pulse-stat="sessions"]').count()).toBe(0);
      expect(await page.locator('[data-pulse-stat="runs"]').textContent()).toBe(
        "4 background runs",
      );

      await chips.getByRole("button", { name: "Conversations" }).click();
      await expect
        .poll(() => timeline(page))
        .toEqual([historyKeys.roof, historyKeys.camping, historyKeys.forms]);
      expect(await page.locator('[data-pulse-stat="runs"]').count()).toBe(0);
      expect(await gateway.getRequests("cron.runs")).toHaveLength(1);

      await chips.getByRole("button", { name: "Everything" }).click();
      const searches = (await gateway.getRequests("cron.runs")).length;
      await page.getByRole("searchbox", { name: "Search History…" }).fill("bill");
      const search = await gateway.waitForRequest("cron.runs", { after: searches });
      expect(search.params).toMatchObject({ query: "bill", offset: 0 });
      expect(new URL(page.url()).searchParams.get("q")).toBe("bill");
    });
  });

  it("asks the Gateway for the runs that started in the window", async () => {
    await suite.withPage(desktop, async ({ page }) => {
      // Finished an hour ago but started before the last 24 hours, so it belongs to an older window.
      const backup = {
        ...historyRuns[1]!,
        jobId: "backup",
        jobName: "Nightly backup",
        runId: "cron-request.backup-long",
        ts: historyNow - hour,
        runAtMs: historyNow - 25 * hour,
      };
      const gateway = await openHistory(page, "?view=history&time=24h&kind=runs", {
        runs: [...historyRuns, backup],
      });
      await expect.poll(() => timeline(page)).toEqual([runKey(0), runKey(1), runKey(2)]);
      expect((await gateway.getRequests("cron.runs"))[0]?.params).toMatchObject({
        sinceMs: historyNow - 24 * hour,
        offset: 0,
      });
      expect(await page.locator('[data-pulse-stat="runs"]').textContent()).toBe(
        "3 background runs",
      );
    });
  });

  it("counts every run in the window and pages older ones in from the Gateway's next offset", async () => {
    await suite.withPage(desktop, async ({ page }) => {
      const many = Array.from({ length: 60 }, (_, index) => {
        const startedAt = historyNow - (index + 1) * 2 * hour;
        return {
          ...historyRuns[1]!,
          runId: `cron-request.brief-${index}`,
          ts: startedAt + 41_000,
          runAtMs: startedAt,
        };
      });
      const gateway = await openHistory(page, "?view=history&time=7d&kind=runs", { runs: many });
      const key = (index: number) => `run:${many[index]!.jobId}:${many[index]!.runId}`;
      // The 50th run started before the oldest `ts` read, where an unread run could still start,
      // so the timeline holds it back until the older page arrives.
      await expectCount(page.locator("[data-history-run]")).toBe(49);
      // The Gateway counted all 60, so the pulse does not wait for the older page.
      expect(await page.locator('[data-pulse-stat="runs"]').textContent()).toBe(
        "60 background runs",
      );
      const before = (await gateway.getRequests("cron.runs")).length;
      await page.getByRole("button", { name: "Show older background runs" }).click();
      const older = await gateway.waitForRequest("cron.runs", { after: before });
      expect(older.params).toMatchObject({
        offset: 50,
        sinceMs: historyNow - 7 * 24 * hour,
        untilMs: many[0]!.ts + 1,
      });
      await expectCount(page.locator("[data-history-run]")).toBe(60);
      expect((await timeline(page)).at(-1)).toBe(key(59));
      expect(await page.getByRole("button", { name: "Show older background runs" }).count()).toBe(
        0,
      );
    });
  });

  it("opens a run on its automation page with that run shown, and a conversation in its chat", async () => {
    await suite.withPage(desktop, async ({ page }) => {
      const gateway = await openHistory(page);
      await row(page, runKey(3)).locator("[data-history-run]").waitFor();
      expect(await row(page, runKey(3)).locator("[data-history-run]").getAttribute("href")).toBe(
        "/automations?activity",
      );
      const bill = historyRuns[0]!;
      const link = row(page, runKey(0)).locator("[data-history-run]");
      await link.click();
      await waitForControlUiRoute(page, {
        routeId: "cron",
        search: `?${new URLSearchParams({ job: bill.jobId, run: bill.runId! })}`,
      });
      const { runs } = await waitForAutomationRunHistory(page, gateway, "job", bill.jobId);
      expect(
        (await gateway.getRequests("cron.runs")).some(
          ({ params }) =>
            (params as { runId?: string }).runId === bill.runId &&
            (params as { id?: string }).id === bill.jobId,
        ),
      ).toBe(true);
      await page.getByText("Showing the linked run.", { exact: true }).waitFor();
      await expectCount(runs).toBe(1);
      await runs.getByText("Sign-in rejected for the third time; paused itself.").first().waitFor();
      await page.goBack();
      await expect.poll(() => new URL(page.url()).search).toBe("?view=history");
      const forms = page.locator(`[data-activity-session="${historyKeys.forms}"]`);
      await forms.waitFor();
      await forms.click();
      await expect.poll(() => new URL(page.url()).pathname).toContain("school-forms");
    });
  });

  it("reads runs only on History, never on Now or Watching, and opens them from All runs", async () => {
    await suite.withPage(desktop, async ({ page }) => {
      await page.clock.setFixedTime(new Date(historyNow));
      const gateway = await installHistoryGateway(page);
      await page.goto(`${suite.server.baseUrl}activity?view=now`);
      await page.locator("#activity-live-panel").waitFor();
      expect(await page.locator('#activity-mode-tab-now[aria-selected="true"]').count()).toBe(1);
      await page.getByRole("tab", { name: "Watching" }).click();
      await page.locator("#activity-watching-panel").waitFor();
      expect(await gateway.getRequests("cron.runs")).toHaveLength(0);
      await page
        .locator("#activity-watching-panel")
        .getByRole("link", { name: "All runs", exact: true })
        .click();
      await expect.poll(() => new URL(page.url()).search).toBe("?view=history&kind=runs");
      await gateway.waitForRequest("cron.runs");
      await expect.poll(() => timeline(page)).toEqual([runKey(0), runKey(1), runKey(2), runKey(3)]);
      expect(
        await page
          .locator(".activity-feed__kind-filter")
          .getByRole("button", { name: "Background runs" })
          .getAttribute("aria-pressed"),
      ).toBe("true");
    });
  });

  it("opens Needs you for a bare link while something waits, and History for links with people or filters", async () => {
    await suite.withPage(desktop, async ({ page }) => {
      await page.clock.setFixedTime(new Date(historyNow));
      await installHistoryGateway(page);
      await page.goto(`${suite.server.baseUrl}activity`);
      await page.locator("#activity-needs-you-panel .activity-needs-you__row").first().waitFor();
      expect(await page.locator('#activity-mode-tab-needs-you[aria-selected="true"]').count()).toBe(
        1,
      );
      await page.goto(`${suite.server.baseUrl}activity?time=30d`);
      await page.locator(".activity-feed").waitFor();
      expect(await page.locator('#activity-mode-tab-history[aria-selected="true"]').count()).toBe(
        1,
      );
      await page.goto(`${suite.server.baseUrl}activity/profile-ada`);
      await page.locator(".activity-feed").waitFor();
      expect(await page.locator('#activity-mode-tab-history[aria-selected="true"]').count()).toBe(
        1,
      );
    });
  });

  it("fits the timeline and its filters in a 390 px phone", async () => {
    await suite.withPage(
      { ...desktop, viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        await openHistory(page);
        await expectCount(page.locator("[data-history-run]")).toBe(historyRuns.length);
        const overflow = await page.evaluate(
          () => document.scrollingElement!.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow).toBeLessThanOrEqual(0);
        const chips = await page.locator(".activity-feed__kind-filter").boundingBox();
        const search = await page.locator(".activity-feed__search").boundingBox();
        expect(chips!.width).toBeGreaterThan(300);
        expect(chips!.y).toBeLessThan(search!.y);
        const bill = row(page, runKey(0));
        expect(await bill.locator("[data-history-source]").isVisible()).toBe(true);
        expect(await bill.locator("[data-history-outcome]").isVisible()).toBe(true);
        const box = await bill.boundingBox();
        expect(box!.x + box!.width).toBeLessThanOrEqual(390);
      },
    );
  });

  it.each([
    { width: 1320, height: 1000 },
    { width: 390, height: 844 },
  ])("puts the pulse card directly under the filter toolbar at $width px", async (viewport) => {
    await suite.withPage({ ...desktop, viewport }, async ({ page }) => {
      await openHistory(page);
      await expectCount(page.locator("[data-history-run]")).toBe(historyRuns.length);
      const pulse = page.locator(
        "openclaw-activity-page .activity-pulse:not(.activity-pulse--loading)",
      );
      await pulse.waitFor();
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        await page.screenshot({
          path: path.join(suite.artifactDir, `history-${viewport.width}.png`),
        });
      }
      const toolbar = await page
        .locator("openclaw-activity-page .activity-feed__toolbar")
        .boundingBox();
      const card = await pulse.boundingBox();
      // Only the toolbar's own padding separates them: the feedback slot holds no row open.
      expect(Math.abs(card!.y - (toolbar!.y + toolbar!.height))).toBeLessThan(1);
    });
  });
});
