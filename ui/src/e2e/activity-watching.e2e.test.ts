import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { installMockGateway, waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import { compactCronJobFixture } from "../test-helpers/cron.ts";
import { expectCount, showText } from "./activity-assertions.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  cronJob,
  cronList,
  cronRuns,
  cronSidebarFeatureMethods,
} from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Activity Watching mocked Gateway E2E",
  startServerBeforeBrowser: true,
  unavailableMessage: (executable) => `Playwright Chromium is unavailable at ${executable}`,
});

const now = Date.now();
const daily = { kind: "cron", expr: "0 6 * * *" } as const;
const jobs = [
  cronJob("bill-watch", "bill-watch", {
    displayName: "Bill watch",
    description: "The electric bill going up",
    configRevision: "bill-1",
    schedule: daily,
    state: { lastRunStatus: "error", lastError: "Login rejected", lastRunAtMs: now - 3_600_000 },
  }),
  cronJob("price-drops", "price-drops", {
    displayName: "Price watch",
    description: "Price drops on things you bought",
    configRevision: "prices-1",
    schedule: daily,
    state: {
      lastRunStatus: "ok",
      lastRunAtMs: now - 7_200_000,
      nextRunAtMs: now + 7_200_000,
      lastMeaningfulResult: { outcome: "done", summary: "Nothing changed", atMs: now - 7_200_000 },
    },
  }),
  cronJob("clerk-reply", "clerk-reply", {
    description: "A reply from the county clerk",
    configRevision: "clerk-1",
    state: { lastRunStatus: "ok", lastRunAtMs: now - 600_000, nextRunAtMs: now + 60_000 },
  }),
  cronJob("morning-brief", "morning-brief", {
    displayName: "Morning brief",
    configRevision: "brief-1",
    schedule: daily,
    state: { lastRunStatus: "ok", lastRunAtMs: now - 86_400_000, nextRunAtMs: now + 3_600_000 },
  }),
  cronJob("listings", "listings", {
    description: "Apartment listings under $2,400 that allow dogs",
    configRevision: "listings-1",
    enabled: false,
    state: { lastRunStatus: "ok", lastRunAtMs: now - 5 * 86_400_000 },
  }),
];
const byId = (id: string) => jobs.find((job) => job.id === id)!;

async function installWatching(page: Page) {
  return installMockGateway(page, {
    featureMethods: [...cronSidebarFeatureMethods, "cron.update", "cron.run", "question.list"],
    methodResponses: {
      "cron.list": {
        cases: [
          {
            match: { compact: true },
            response: {
              ...cronList(jobs, "watching-1"),
              jobs: jobs.map((job) => ({
                ...compactCronJobFixture(job),
                ...(job.displayName ? { displayName: job.displayName } : {}),
              })),
            },
          },
          { response: cronList(jobs, "watching-1") },
        ],
      },
      "cron.get": { cases: jobs.map((job) => ({ match: { id: job.id }, response: job })) },
      "cron.update": {
        cases: jobs.map((job) => ({
          match: { id: job.id },
          response: { ...job, enabled: !job.enabled },
        })),
      },
      "cron.runs": cronRuns([]),
      "cron.status": { enabled: true, triggersEnabled: true, jobs: jobs.length },
      "question.list": { questions: [] },
    },
  });
}

async function openWatching(page: Page) {
  const gateway = await installWatching(page);
  await page.goto(`${suite.server.baseUrl}activity?view=watching`);
  await waitForControlUiRoute(page, { routeId: "activity", search: "?view=watching" });
  const panel = page.locator("#activity-watching-panel");
  await expectCount(panel.locator(".activity-watching__row")).toBe(jobs.length);
  return { gateway, panel };
}

const row = (page: Page, id: string) =>
  page.locator(`#activity-watching-panel .activity-watching__row[data-automation-id="${id}"]`);

async function capture(page: Page, name: string, target = page.locator("body")) {
  await writeFile(
    path.join(suite.artifactDir, `${name}.png`),
    await target.screenshot({ animations: "disabled", caret: "hide" }),
  );
}

async function sidebarShot(page: Page, name: string) {
  const right = await page
    .locator(".sidebar-online__overview")
    .evaluate((element) => element.getBoundingClientRect().right);
  const viewport = page.viewportSize()!;
  await writeFile(
    path.join(suite.artifactDir, `${name}.png`),
    await page.screenshot({
      animations: "disabled",
      caret: "hide",
      clip: { x: 0, y: 0, width: Math.ceil(right) + 12, height: viewport.height },
    }),
  );
}

async function railShot(page: Page, name: string) {
  // The sidebar's column is the widest ancestor of the rail that stays narrower than the page.
  const right = await page.locator(".sidebar-rail").evaluate((rail) => {
    let box = rail.getBoundingClientRect();
    for (let node = rail.parentElement; node; node = node.parentElement) {
      const rect = node.getBoundingClientRect();
      if (rect.width >= innerWidth / 2) {
        break;
      }
      if (rect.width > 0) {
        box = rect;
      }
    }
    return box.right;
  });
  const viewport = page.viewportSize()!;
  await writeFile(
    path.join(suite.artifactDir, `${name}.png`),
    await page.screenshot({
      animations: "disabled",
      caret: "hide",
      clip: { x: 0, y: 0, width: Math.ceil(right) + 12, height: viewport.height },
    }),
  );
}

suite.define(() => {
  it("lists every automation by purpose in Needs attention, Active and Paused, with its next check, last result and actions", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 1320, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const { gateway, panel } = await openWatching(page);
        expect(await panel.locator(".activity-watching__group-title").allTextContents()).toEqual([
          "Needs attention",
          "Active",
          "Paused",
        ]);
        expect(await panel.locator(".activity-watching__title").allTextContents()).toEqual([
          "The electric bill going up",
          "A reply from the county clerk",
          "Morning brief",
          "Price drops on things you bought",
          "Apartment listings under $2,400 that allow dogs",
        ]);
        await showText(row(page, "price-drops").locator(".activity-watching__name"), "Price watch");
        await showText(row(page, "clerk-reply").locator(".activity-watching__name"), "clerk-reply");
        await expectCount(row(page, "morning-brief").locator(".activity-watching__name")).toBe(0);
        await showText(row(page, "bill-watch").locator(".activity-watching__last"), "Failed");
        await showText(
          row(page, "bill-watch").locator(".activity-watching__last"),
          "Login rejected",
        );
        await showText(
          row(page, "price-drops").locator(".activity-watching__last"),
          "Nothing changed",
        );
        await showText(row(page, "price-drops").locator(".activity-watching__next"), "Daily");
        await showText(row(page, "listings").locator(".activity-watching__next"), "Paused");

        // Needs you titles an automation by the same rule as Watching.
        await expectCount(page.locator(".activity-needs-you__row")).toBe(2);
        expect(
          await page
            .locator(".activity-needs-you__row .activity-needs-you__title")
            .allTextContents(),
        ).toEqual(["The electric bill going up", "Price drops on things you bought"]);
        const needsYou = await page.locator(".activity-needs-you__row").count();
        const entry = page.locator(".sidebar-online__overview a[href='/activity']");
        await showText(entry.locator(".nav-item__count"), String(needsYou));
        const rail = page.locator(".sidebar-rail [data-rail-activity]");
        await showText(rail.locator(".sidebar-rail__count"), String(needsYou));
        expect(await rail.getAttribute("aria-label")).toBe(`Activity, ${needsYou} items need you`);
        await expectCount(page.locator('[data-sidebar-entry="route:cron"]')).toBe(0);
        await capture(page, "desktop-1320-watching");
        await sidebarShot(page, "desktop-1320-sidebar-activity-count");

        // With the People view closed, the rail's Activity entry still carries the count.
        await page.locator('.sidebar-rail [data-navigation-view="sessions"]').click();
        await expectCount(page.locator(".sidebar-online__overview")).toBe(0);
        await showText(rail.locator(".sidebar-rail__count"), String(needsYou));
        await railShot(page, "desktop-1320-rail-count");
        await page.goBack();
        await waitForControlUiRoute(page, { routeId: "activity", search: "?view=watching" });

        await row(page, "price-drops").getByRole("button", { name: "Pause", exact: true }).click();
        await expect
          .poll(async () =>
            (await gateway.getRequests("cron.update")).map((request) => request.params),
          )
          .toEqual([
            { id: "price-drops", expectedConfigRevision: "prices-1", patch: { enabled: false } },
          ]);
        await row(page, "listings").getByRole("button", { name: "Resume", exact: true }).click();
        await expect.poll(async () => (await gateway.getRequests("cron.update")).length).toBe(2);
        expect((await gateway.getRequests("cron.update"))[1]?.params).toEqual({
          id: "listings",
          expectedConfigRevision: "listings-1",
          patch: { enabled: true },
        });

        await row(page, "price-drops")
          .getByRole("button", { name: "More actions for Price watch", exact: true })
          .click();
        const menu = page.getByRole("menu");
        await showText(menu, "Run now");
        await showText(menu, "Edit");
        await showText(menu, "Delete");
        await page.keyboard.press("Escape");

        await row(page, "clerk-reply").locator("a.activity-watching__open").click();
        await waitForControlUiRoute(page, { routeId: "cron", search: "?job=clerk-reply" });
        await expect
          .poll(() =>
            page.locator('.cron-page[data-panel-mode="job"] .cron-detail-title').textContent(),
          )
          .toBe("clerk-reply");
      },
    );
  });

  it("sends /automations to Watching and keeps automation links working", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 1320, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        await installWatching(page);
        for (const address of ["automations", "cron"]) {
          await page.goto(`${suite.server.baseUrl}${address}`);
          await waitForControlUiRoute(page, { routeId: "activity", search: "?view=watching" });
          expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(
            "/activity?view=watching",
          );
          await expectCount(page.locator("#activity-watching-panel .activity-watching__row")).toBe(
            jobs.length,
          );
        }
        await page.goto(`${suite.server.baseUrl}automations?job=bill-watch`);
        await waitForControlUiRoute(page, { routeId: "cron", search: "?job=bill-watch" });
        await expect
          .poll(() =>
            page.locator('.cron-page[data-panel-mode="job"] .cron-detail-title').textContent(),
          )
          .toBe(byId("bill-watch").displayName);
        await page.goto(`${suite.server.baseUrl}automations?job=bill-watch&tab=settings`);
        await page.locator("fieldset.cron-editor").waitFor();
        await page.goto(`${suite.server.baseUrl}automations?activity`);
        await page.locator('.cron-page[data-panel-mode="activity"]').waitFor();
      },
    );
  });

  it("keeps only the purpose, last result and next check on a phone", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 390, height: 844 }, serviceWorkers: "block" },
      async ({ page }) => {
        await openWatching(page);
        const prices = row(page, "price-drops");
        expect(await prices.locator(".activity-watching__title").isVisible()).toBe(true);
        expect(await prices.locator(".activity-watching__last").isVisible()).toBe(true);
        expect(await prices.locator(".activity-watching__next").isVisible()).toBe(true);
        expect(await prices.locator(".activity-watching__name").isVisible()).toBe(false);
        // Pause and resume move into the row menu, which stays one tap away.
        expect(await prices.getByRole("button", { name: "Pause", exact: true }).isVisible()).toBe(
          false,
        );
        expect(
          await prices
            .getByRole("button", { name: "More actions for Price watch", exact: true })
            .isVisible(),
        ).toBe(true);
        const width = await page.evaluate(() => document.documentElement.scrollWidth);
        expect(width).toBeLessThanOrEqual(390);
        await capture(page, "phone-390-watching");
      },
    );
  });
});
