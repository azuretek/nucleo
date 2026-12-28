import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserContextOptions, Page } from "playwright";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { cronListResponseFixture } from "../test-helpers/cron.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { cronList, cronSidebarFeatureMethods } from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI automation setup guide",
  startServerBeforeBrowser: true,
});

const captureProof = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";
const ZONE = "America/New_York";
const VIEWPORTS = [
  { name: "phone", width: 390, height: 844 },
  { name: "desktop", width: 1_320, height: 900 },
] as const;

function contextOptions(viewport: (typeof VIEWPORTS)[number]): BrowserContextOptions {
  return {
    locale: "en-US",
    timezoneId: ZONE,
    serviceWorkers: "block",
    viewport: { width: viewport.width, height: viewport.height },
    hasTouch: viewport.name === "phone",
    isMobile: viewport.name === "phone",
  };
}

function installGateway(page: Page) {
  return installMockGateway(page, {
    featureMethods: cronSidebarFeatureMethods,
    methodResponses: {
      "cron.list": cronListResponseFixture(cronList([], "setup-wizard-fixture")),
      "cron.runs": {
        entries: [],
        total: 0,
        offset: 0,
        limit: 50,
        hasMore: false,
        nextOffset: null,
      },
      "cron.status": { enabled: true, jobs: 0, nextWakeAtMs: null },
      "cron.add": { id: "created-automation" },
      "cron.remove": { ok: true, removed: true },
      "cron.run": {
        ok: true,
        enqueued: true,
        runId: "trial-run",
        run: {
          ts: 1,
          jobId: "created-automation",
          action: "finished",
          status: "ok",
          summary:
            "The status page reports a new incident. Details: https://status.example.invalid/1",
        },
      },
    },
  });
}

async function capture(page: Page, name: string, viewport: (typeof VIEWPORTS)[number]) {
  if (!captureProof) {
    return;
  }
  const frame = await takeControlUiScreenshotFrame(
    page,
    page.locator("body"),
    [page.locator(".cron-setup")],
    { animations: "disabled", fullPage: true },
  );
  await writeFile(path.join(suite.artifactDir, `after-${name}-${viewport.width}.png`), frame.png);
}

async function openGuide(page: Page) {
  await page.goto(`${suite.server.baseUrl}cron`);
  await page.locator('[data-test-id="cron-setup-entry"]:visible').first().click();
  await page.locator(".cron-setup").waitFor();
}

const next = (page: Page) => page.locator('[data-test-id="cron-setup-next"]').click();

suite.define(() => {
  for (const viewport of VIEWPORTS) {
    it(`creates a watcher through the guide at ${viewport.width} px, after a trial that sends nothing`, async () => {
      await suite.withPage(contextOptions(viewport), async ({ page }) => {
        const gateway = await installGateway(page);
        await openGuide(page);
        await capture(page, "1-pattern", viewport);
        await page.locator('[data-setup-pattern="watch"]').click();

        await page.locator("#cron-setup-instruction").fill("Check the example status page");
        await page.locator("#cron-setup-title").fill("Status page watcher");
        await capture(page, "2-describe", viewport);
        await next(page);

        await page.locator("#cron-setup-hours").fill("2");
        await expect
          .poll(() => page.locator('[data-test-id="cron-setup-next-run"]').textContent())
          .toContain("First run");
        await capture(page, "3-when", viewport);
        await next(page);

        const quiet = page.getByRole("switch", { name: "Stay quiet when there is nothing new" });
        expect(await quiet.isChecked()).toBe(true);
        expect(await page.locator("#cron-setup-failures").inputValue()).toBe("2");
        await capture(page, "4-hear", viewport);
        await next(page);
        await capture(page, "5-review", viewport);

        await page.locator('[data-test-id="cron-setup-try"]').click();
        const notification = page.locator('[data-test-id="cron-setup-trial-notification"]');
        await notification.waitFor();
        expect(await notification.textContent()).toContain("From Status page watcher");
        expect(await notification.textContent()).not.toContain("https://");
        await notification.scrollIntoViewIfNeeded();
        await capture(page, "6-trial", viewport);

        const trialAdd = (await gateway.getRequests("cron.add"))[0];
        expect(trialAdd?.params).toMatchObject({
          enabled: false,
          failureAlert: false,
          delivery: { mode: "none" },
          labels: { "setup.trial": "true" },
        });
        expect(trialAdd?.params).not.toHaveProperty("notifyOnResult");
        expect(trialAdd?.params).not.toHaveProperty("resultConversation");
        expect(await gateway.getRequests("cron.remove")).toHaveLength(1);

        await page.locator('[data-test-id="cron-setup-create"]').click();
        await expect.poll(async () => (await gateway.getRequests("cron.add")).length).toBe(2);
        const created = (await gateway.getRequests("cron.add"))[1];
        expect(created?.params).toMatchObject({
          description: "Status page watcher",
          enabled: true,
          notifyOnResult: true,
          resultConversation: true,
          failureAlert: { after: 2, notificationsOnly: true },
          schedule: { kind: "every", everyMs: 7_200_000 },
          labels: { "setup.pattern": "watch" },
          payload: { kind: "agentTurn" },
        });
        const createdParams = created?.params as { payload?: { message?: string } } | undefined;
        expect(createdParams?.payload?.message).toMatch(
          /^Check the example status page\n\nOnly report what is new/u,
        );
        await expect.poll(() => new URL(page.url()).search).toBe("?job=created-automation");
      });
    });

    it(`creates a daily brief through the guide at ${viewport.width} px in the person's time zone`, async () => {
      await suite.withPage(contextOptions(viewport), async ({ page }) => {
        const gateway = await installGateway(page);
        await openGuide(page);
        await page.locator('[data-setup-pattern="brief"]').click();
        await page.locator(".cron-setup__example").first().click();
        expect(await page.locator("#cron-setup-instruction").inputValue()).toContain(
          "Summarize my calendar",
        );
        await next(page);
        await page.locator("#cron-setup-time").fill("06:30");
        expect(await page.locator(".cron-setup").textContent()).toContain(ZONE);
        await next(page);
        expect(await page.locator("#cron-setup-failures").inputValue()).toBe("1");
        await next(page);
        expect(await page.locator('[data-test-id="cron-setup-summary"]').textContent()).toContain(
          "Every day at 06:30",
        );
        await page.locator('[data-test-id="cron-setup-create"]').click();
        await expect.poll(async () => (await gateway.getRequests("cron.add")).length).toBe(1);
        expect((await gateway.getRequests("cron.add"))[0]?.params).toMatchObject({
          notifyOnResult: true,
          resultConversation: true,
          failureAlert: { after: 1, notificationsOnly: true },
          schedule: { kind: "cron", expr: "30 6 * * *", tz: ZONE, staggerMs: 0 },
          labels: { "setup.pattern": "brief" },
        });
        // Nothing ran: Create saves, it does not try.
        expect(await gateway.getRequests("cron.run")).toHaveLength(0);
      });
    });
  }

  it("opens a new chat with an unsent prompt that asks for a review link, not a saved automation", async () => {
    await suite.withPage(contextOptions(VIEWPORTS[1]), async ({ page }) => {
      const gateway = await installGateway(page);
      await openGuide(page);
      await page.locator('[data-setup-pattern="watch"]').click();
      await page.locator("#cron-setup-instruction").fill("Check the example status page");
      await page.locator('[data-test-id="cron-setup-agent"]').click();
      await expect.poll(() => new URL(page.url()).pathname).toMatch(/new/u);
      // The guide's own field leaves with the page; only then is the first field the composer.
      await page.locator("#cron-setup-instruction").waitFor({ state: "detached" });
      const composer = page.locator("textarea").first();
      await expect
        .poll(() => composer.inputValue())
        .toContain("do not create or change any automation with the automations tool");
      const prompt = await composer.inputValue();
      expect(prompt).toContain("Check the example status page");
      const link = /(\S+\?setup&pattern=watch&\S+)/u.exec(prompt)?.[1];
      expect(link).toBeDefined();
      expect(new URL(link!).searchParams.get("instruction")).toBe("Check the example status page");
      expect(await gateway.getRequests("cron.add")).toHaveLength(0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("opens a draft link on the review step and saves nothing until Create", async () => {
    await suite.withPage(contextOptions(VIEWPORTS[0]), async ({ page }) => {
      const gateway = await installGateway(page);
      const draft = new URLSearchParams({
        pattern: "brief",
        title: "Morning brief",
        instruction: "Summarize my calendar for today.",
        when: "weekdays~06:45",
        failures: "off",
      });
      await page.goto(`${suite.server.baseUrl}cron?setup&${draft.toString()}`);
      await page.locator('[data-test-id="cron-setup-from-link"]').waitFor();
      const summary = await page.locator('[data-test-id="cron-setup-summary"]').textContent();
      expect(summary).toContain("Weekdays at 06:45");
      expect(summary).toContain("Morning brief");
      expect(
        await page.locator('[data-test-id="cron-setup-instruction-preview"]').textContent(),
      ).toContain("Summarize my calendar for today.");
      await capture(page, "7-draft-link", VIEWPORTS[0]);
      expect(await gateway.getRequests("cron.add")).toHaveLength(0);
      await page.locator('[data-test-id="cron-setup-create"]').click();
      await expect.poll(async () => (await gateway.getRequests("cron.add")).length).toBe(1);
      expect((await gateway.getRequests("cron.add"))[0]?.params).toMatchObject({
        description: "Morning brief",
        failureAlert: false,
        schedule: { kind: "cron", expr: "45 6 * * 1-5", tz: ZONE },
        labels: { "setup.pattern": "brief" },
      });
    });
  });
});
