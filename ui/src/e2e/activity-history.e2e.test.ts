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

async function openHistory(page: Page, search = "?view=history") {
  await page.clock.setFixedTime(new Date(historyNow));
  const gateway = await installHistoryGateway(page);
  await page.goto(`${suite.server.baseUrl}activity${search}`);
  await waitForControlUiRoute(page, { routeId: "activity", search });
  await gateway.emitGatewayEvent("exec.approval.requested", historyApproval);
  return gateway;
}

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
      await page.goto(`${suite.server.baseUrl}activity`);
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

  it("opens Now for a bare link and History for links with people or filters", async () => {
    await suite.withPage(desktop, async ({ page }) => {
      await page.clock.setFixedTime(new Date(historyNow));
      await installHistoryGateway(page);
      await page.goto(`${suite.server.baseUrl}activity`);
      await page.locator("#activity-live-panel").waitFor();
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
});
