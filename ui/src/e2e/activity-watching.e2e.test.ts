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
import { waitForCommittedNewSessionDraft } from "./new-session-page.test-support.ts";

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

const dueAt = new Date(now - 14 * 86_400_000).toISOString();
const failedAtMs = now - 14 * 86_400_000 + 60_000;
const attentionJobs = [
  cronJob("tidy-once", "tidy-once", {
    description: "Tidy the downloads folder once",
    configRevision: "tidy-1",
    enabled: false,
    deleteAfterRun: true,
    labels: { kind: "cleanup" },
    schedule: { kind: "at", at: dueAt },
    payload: {
      kind: "command",
      argv: ["/usr/local/bin/tidy-downloads", "--dry-run=false"],
      env: { TIDY_TOKEN: "synthetic-secret-value" },
    },
    delivery: { mode: "announce" },
    state: {
      lastRunAtMs: failedAtMs,
      lastRunStatus: "error",
      lastError: "command exited with code 1",
      lastDiagnosticSummary: 'command error with no output: "/usr/local/bin/tidy-downloads"',
      consecutiveErrors: 1,
      lastDelivered: false,
      lastDeliveryStatus: "not-delivered",
      lastFailureNotificationDeliveryStatus: "not-requested",
    },
  }),
  cronJob("missed-once", "missed-once", {
    description: "Send the reminder once",
    configRevision: "missed-1",
    enabled: false,
    schedule: { kind: "at", at: dueAt },
  }),
  cronJob("done-once", "done-once", {
    description: "Archive last year's receipts once",
    configRevision: "done-1",
    enabled: false,
    schedule: { kind: "at", at: dueAt },
    state: { lastRunAtMs: failedAtMs, lastRunStatus: "ok", oneShotEnded: true },
  }),
  byId("price-drops"),
];

async function installWatching(page: Page, listed = jobs) {
  return installMockGateway(page, {
    featureMethods: [...cronSidebarFeatureMethods, "cron.update", "cron.run", "question.list"],
    methodResponses: {
      "cron.list": {
        cases: [
          {
            match: { compact: true },
            response: {
              ...cronList(listed, "watching-1"),
              jobs: listed.map((job) => ({
                ...compactCronJobFixture(job),
                ...(job.displayName ? { displayName: job.displayName } : {}),
              })),
            },
          },
          { response: cronList(listed, "watching-1") },
        ],
      },
      "cron.get": { cases: listed.map((job) => ({ match: { id: job.id }, response: job })) },
      "cron.update": {
        cases: listed.map((job) => ({
          match: { id: job.id },
          response: { ...job, enabled: !job.enabled },
        })),
      },
      "cron.run": { ok: true, ran: true },
      "cron.runs": cronRuns([]),
      "cron.status": { enabled: true, triggersEnabled: true, jobs: listed.length },
      "question.list": { questions: [] },
    },
  });
}

async function openWatching(page: Page, listed = jobs) {
  const gateway = await installWatching(page, listed);
  await page.goto(`${suite.server.baseUrl}activity?view=watching`);
  await waitForControlUiRoute(page, { routeId: "activity", search: "?view=watching" });
  const panel = page.locator("#activity-watching-panel");
  await expectCount(panel.locator(".activity-watching__row")).toBe(
    listed.filter((job) => job.id !== "done-once").length,
  );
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

        await row(page, "listings")
          .getByRole("button", { name: "More actions for listings", exact: true })
          .click();
        await showText(page.getByRole("menu"), "Turn back on");
        await page.keyboard.press("Escape");

        await row(page, "price-drops").getByRole("button", { name: "Pause", exact: true }).click();
        await expect
          .poll(async () =>
            (await gateway.getRequests("cron.update")).map((request) => request.params),
          )
          .toEqual([
            { id: "price-drops", expectedConfigRevision: "prices-1", patch: { enabled: false } },
          ]);
        await expectCount(page.getByRole("button", { name: "Resume", exact: true })).toBe(0);
        await row(page, "listings")
          .getByRole("button", { name: "Turn back on", exact: true })
          .click();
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
        // Pause and Turn back on move into the row menu, which stays one tap away.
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

  it("keeps a one-time automation that failed and turned itself off in Needs attention and drafts a fix for the agent", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 1320, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const { gateway, panel } = await openWatching(page, attentionJobs);
        await capture(page, "desktop-1320-attention");
        expect(await panel.locator(".activity-watching__group-title").allTextContents()).toEqual([
          "Needs attention",
          "Active",
        ]);
        const attention = panel.locator('[data-watching-group="attention"]');
        expect(await attention.locator(".activity-watching__title").allTextContents()).toEqual([
          "Send the reminder once",
          "Tidy the downloads folder once",
        ]);
        await expectCount(row(page, "done-once")).toBe(0);
        const failed = row(page, "tidy-once");
        expect(await failed.locator(".activity-watching__status").textContent()).toMatch(
          /^Failed on [A-Z][a-z]{2} \d{1,2} and turned itself off\. Nobody was alerted\.$/u,
        );
        await showText(failed.locator(".activity-watching__last"), "command exited with code 1");
        expect(
          await row(page, "missed-once").locator(".activity-watching__status").textContent(),
        ).toMatch(/^Was due on [A-Z][a-z]{2} \d{1,2} and never ran\.$/u);
        for (const id of ["tidy-once", "missed-once"]) {
          expect(await row(page, id).locator(".activity-watching__next").textContent()).toBe(
            "No check scheduled",
          );
        }
        await expectCount(failed.getByRole("button", { name: "Resume", exact: true })).toBe(0);
        await expectCount(failed.getByRole("button", { name: "Turn back on", exact: true })).toBe(
          1,
        );
        const needsYou = page.locator(".activity-needs-you__row");
        expect(await needsYou.locator(".activity-needs-you__title").allTextContents()).toEqual([
          "Tidy the downloads folder once",
          "Send the reminder once",
          "Price drops on things you bought",
        ]);
        expect(await needsYou.first().locator(".activity-needs-you__status").textContent()).toMatch(
          /^Failed on [A-Z][a-z]{2} \d{1,2} and turned itself off\. Nobody was alerted\.$/u,
        );
        await showText(
          needsYou.first().locator(".activity-needs-you__detail"),
          "command exited with code 1",
        );
        await expectCount(needsYou.first().getByRole("button", { name: "Fix with agent" })).toBe(1);

        await failed
          .getByRole("button", { name: "More actions for tidy-once", exact: true })
          .click();
        const menu = page.getByRole("menu");
        for (const label of ["Fix with agent", "Run again", "Turn back on", "Edit", "Delete"]) {
          await showText(menu, label);
        }
        await page.keyboard.press("Escape");

        await page.goto(`${suite.server.baseUrl}new?agent=main`);
        await waitForControlUiRoute(page, { routeId: "new-session" });
        await page.locator(".new-session-page__message").fill("An older unsent note");
        await waitForCommittedNewSessionDraft(page, "An older unsent note", 0);
        await page.goBack();
        await waitForControlUiRoute(page, { routeId: "activity", search: "?view=watching" });
        await row(page, "tidy-once")
          .getByRole("button", { name: "More actions for tidy-once", exact: true })
          .click();
        await page.getByRole("menuitem", { name: "Fix with agent" }).click();
        await waitForControlUiRoute(page, { routeId: "new-session" });
        const composer = page.locator(".new-session-page__message");
        await expect
          .poll(() => composer.inputValue())
          .toContain("Automation: Tidy the downloads folder once");
        const prompt = await composer.inputValue();
        for (const line of [
          "Name: tidy-once",
          "ID: tidy-once",
          "Runs: the command /usr/local/bin/tidy-downloads --dry-run=false",
          "with environment variables TIDY_TOKEN set (values not shown)",
          "Labels: kind=cleanup",
          "Turned on: no",
          "Last error: command exited with code 1",
          'Diagnostics: command error with no output: "/usr/local/bin/tidy-downloads"',
          "Delivery: not-delivered",
          "Failure alert: not set on this job, so only a Gateway default could apply; last alert: not-requested",
          "Change nothing, including this automation, until I approve.",
        ]) {
          expect(prompt).toContain(line);
        }
        expect(prompt).not.toContain("An older unsent note");
        expect(prompt).not.toContain("synthetic-secret-value");
        expect(await gateway.getRequests("cron.get")).toContainEqual(
          expect.objectContaining({ params: { id: "tidy-once" } }),
        );
        expect(await gateway.getRequests("sessions.create")).toEqual([]);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        await capture(page, "desktop-1320-fix-with-agent-composer");
      },
    );
  });

  it("puts the fix actions on an attention row as buttons on a phone", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 390, height: 844 }, serviceWorkers: "block" },
      async ({ page }) => {
        const { gateway } = await openWatching(page, attentionJobs);
        await capture(page, "phone-390-attention");
        const failed = row(page, "tidy-once");
        const buttons = failed.locator(".activity-watching__fix button");
        expect(await buttons.allTextContents()).toEqual([
          "Fix with agent",
          "Run again",
          "Turn back on",
          "Edit",
          "Delete",
        ]);
        expect(await buttons.first().isVisible()).toBe(true);
        expect(await row(page, "price-drops").locator(".activity-watching__fix").count()).toBe(0);
        // The buttons take the place of the row menu; a row without attention keeps the menu.
        expect(await failed.locator(".activity-watching__more").isVisible()).toBe(false);
        expect(await row(page, "price-drops").locator(".activity-watching__more").isVisible()).toBe(
          true,
        );
        expect(await failed.locator(".activity-watching__status").isVisible()).toBe(true);
        expect(await failed.locator(".activity-watching__next").textContent()).toBe(
          "No check scheduled",
        );
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          390,
        );

        await failed.getByRole("button", { name: "Turn back on", exact: true }).click();
        await expect
          .poll(async () =>
            (await gateway.getRequests("cron.update")).map((request) => request.params),
          )
          .toEqual([
            { id: "tidy-once", expectedConfigRevision: "tidy-1", patch: { enabled: true } },
          ]);
        await failed.getByRole("button", { name: "Run again", exact: true }).click();
        await expect
          .poll(async () =>
            (await gateway.getRequests("cron.run")).map((request) => request.params),
          )
          .toEqual([{ id: "tidy-once", mode: "force" }]);
        await failed.getByRole("button", { name: "Delete", exact: true }).click();
        const dialog = page.getByRole("dialog");
        await showText(dialog, "Delete “tidy-once”?");
        await dialog.getByRole("button", { name: "Cancel" }).click();
        await expectCount(dialog).toBe(0);
        expect(await gateway.getRequests("cron.remove")).toEqual([]);

        await failed.getByRole("button", { name: "Fix with agent", exact: true }).click();
        await waitForControlUiRoute(page, { routeId: "new-session" });
        await expect
          .poll(() => page.locator(".new-session-page__message").inputValue())
          .toContain("ID: tidy-once");
        await capture(page, "phone-390-fix-with-agent-composer");

        // Fix with agent sits above the Needs you row's link, so it drafts a fix instead of
        // opening the automation.
        await page.goto(`${suite.server.baseUrl}activity?view=watching`);
        await waitForControlUiRoute(page, { routeId: "activity", search: "?view=watching" });
        await page
          .locator(".activity-needs-you__row")
          .first()
          .getByRole("button", { name: "Fix with agent", exact: true })
          .click();
        await waitForControlUiRoute(page, { routeId: "new-session" });
        await expect
          .poll(() => page.locator(".new-session-page__message").inputValue())
          .toContain("ID: tidy-once");
      },
    );
  });
});
