import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import type { CronJob } from "../api/types.ts";
import { type MockGatewayControls, waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import { expectCount, showText } from "./activity-assertions.test-support.ts";
import {
  historyApproval,
  historyJobs,
  historyKeys,
  historyNow,
  historyRunningSession,
  historyRuns,
  historySessions,
  installHistoryGateway,
} from "./activity-history.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { cronJob } from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Activity tap targets mocked Gateway E2E" });

const minute = 60_000;
const hour = 3_600_000;
const at = (offset: number) => historyNow - offset;
const helperKey = "agent:main:subagent:receipts";

// One household's Activity: something waits on you of every kind, a conversation works with a
// helper and a background command, an automation is running, and History holds both kinds.
const withSession = (key: string, extra: object) => {
  const index = historySessions.findIndex((row) => row.key === key);
  return historySessions.with(index, { ...historySessions[index]!, ...extra });
};
const sessions = withSession(historyKeys.roof, {
  providerReview: {
    id: "review-roof",
    runId: "run-roof",
    explanation: "The provider paused this reply for review.",
    canContinue: true,
  },
});
const taxes = { ...historyRunningSession, backgroundProcessCount: 1 };
const helper = {
  key: helperKey,
  kind: "direct" as const,
  label: "Helper: categorize receipts",
  agentId: "main",
  sessionId: "session-receipts",
  spawnedBy: historyKeys.taxes,
  updatedAt: at(2 * minute),
  hasActiveRun: true,
  status: "running" as const,
  activeRunIds: ["run-receipts"],
};
const [billWatch, morningBrief, priceDrops] = historyJobs as [CronJob, CronJob, CronJob];
// As the Gateway lists them: each automation names its agent and carries its definition revision.
const listed = (job: CronJob, overrides: Partial<CronJob> = {}): CronJob => ({
  ...job,
  ...overrides,
  state: { ...job.state, ...overrides.state },
  agentId: "main",
  configRevision: `${job.id}-1`,
});
const jobs: CronJob[] = [
  listed(billWatch),
  listed(morningBrief, {
    state: { lastDeliveryStatus: "not-delivered", lastDeliveryError: "Messages channel offline" },
  }),
  listed(priceDrops, {
    state: {
      lastMeaningfulResult: {
        outcome: "needs_attention",
        summary: "One refund is possible",
        atMs: at(16 * hour + 30 * minute),
      },
    },
  }),
  listed(
    cronJob("backup", "backup", {
      displayName: "Nightly backup",
      description: "The photo library backed up",
      schedule: { kind: "cron", expr: "0 2 * * *" },
      state: { runningAtMs: at(3 * minute), lastRunStatus: "ok", lastRunAtMs: at(24 * hour) },
    }),
  ),
  listed(
    cronJob("listings", "listings", {
      displayName: "Listings",
      description: "Apartment listings that allow dogs",
      enabled: false,
      state: { lastRunStatus: "ok", lastRunAtMs: at(5 * 24 * hour) },
    }),
  ),
];

const desktop = {
  viewport: { width: 1320, height: 1000 },
  locale: "en-US",
  timezoneId: "UTC",
  serviceWorkers: "block" as const,
};
const phone = { ...desktop, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const widths = [
  { width: 1320, options: desktop },
  { width: 390, options: phone },
];

async function install(page: Page, runs = historyRuns) {
  await page.clock.setFixedTime(new Date(historyNow));
  return installHistoryGateway(page, {
    sessions,
    jobs,
    active: [taxes, helper],
    runs,
    methods: ["cron.update", "cron.run", "cron.get"],
  });
}

async function visit(page: Page, gateway: MockGatewayControls, search: string) {
  await page.goto(`${suite.server.baseUrl}activity${search}`);
  await waitForControlUiRoute(page, { routeId: "activity", search });
  await gateway.emitGatewayEvent("exec.approval.requested", historyApproval);
}

/**
 * Touch on the phone, a pointer click on the desktop, at the middle of what the reader sees,
 * so whatever the page draws on top of that point receives it, as it would a finger.
 */
async function press(target: Locator, touch: boolean) {
  const page = target.page();
  await target.scrollIntoViewIfNeeded();
  // Wait for the layout to settle before aiming.
  let box = await target.boundingBox();
  for (let frame = 0; frame < 30; frame += 1) {
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(resolve));
        }),
    );
    const next = await target.boundingBox();
    if (box && next && next.x === box.x && next.y === box.y && next.height === box.height) {
      break;
    }
    box = next;
  }
  if (!box) {
    throw new Error("The tap target is not on screen");
  }
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await (touch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
}

/** The tap lands in the chat of exactly that conversation, as the shell reports it. */
async function opensSession(
  page: Page,
  _gateway: MockGatewayControls,
  key: string,
  action: () => Promise<void>,
) {
  await action();
  await waitForControlUiRoute(page, { routeId: "chat" });
  await page.waitForFunction(
    (sessionKey) =>
      window.openclawControlUi?.snapshot().routeReady === true &&
      window.openclawControlUi.snapshot().sessionKey === sessionKey,
    key,
  );
}

async function opensAutomation(page: Page, search: string, title: string) {
  await waitForControlUiRoute(page, { routeId: "cron", search });
  await expect
    .poll(() => page.locator('.cron-page[data-panel-mode="job"] .cron-detail-title').textContent())
    .toBe(title);
}

suite.define(() => {
  it.each(widths)(
    "opens each Needs you item from anywhere on its row at $width px",
    ({ options }) =>
      suite.withPage(options, async ({ page }) => {
        const touch = options.viewport.width < 600;
        const gateway = await install(page);
        const row = (kind: string) =>
          page.locator(`.activity-needs-you__row[data-needs-you-kind="${kind}"]`);
        // The row's own text, not its Open button, is what a reader taps.
        const tapRow = async (kind: string) => {
          await visit(page, gateway, "?view=needs-you");
          await expect
            .poll(() =>
              page
                .locator(".activity-needs-you__row")
                .evaluateAll((rows) =>
                  rows.map((item) => item.getAttribute("data-needs-you-kind")),
                ),
            )
            .toContain(kind)
            .catch(async (error: unknown) => {
              const reads = (await gateway.getRequests("cron.list")).map((read) => read.params);
              throw new Error(`No ${kind} row; cron.list reads: ${JSON.stringify(reads)}`, {
                cause: error,
              });
            });
          await press(row(kind).locator(".activity-needs-you__title"), touch);
        };

        await opensSession(page, gateway, historyKeys.roof, () => tapRow("sessionReview"));
        for (const [kind, id, title] of [
          ["automationAttention", "bill-watch", "Bill watch"],
          ["deliveryFailed", "morning-brief", "Morning brief"],
          ["automationResult", "price-drops", "Price watch"],
        ] as const) {
          await tapRow(kind);
          await opensAutomation(page, `?job=${id}`, title);
        }

        await tapRow("question");
        await expect.poll(() => new URL(page.url()).pathname).toBe("/ask/question-camping");
        await gateway.waitForRequest("question.get", { match: { id: "question-camping" } });
        await tapRow("approval");
        await expect.poll(() => new URL(page.url()).pathname).toBe("/approve/approval-quote");
        await gateway.waitForRequest("approval.get", { match: { id: "approval-quote" } });
      }),
  );

  it("still lists automations that need you when Activity reopens after a conversation", () =>
    suite.withPage(desktop, async ({ page }) => {
      const gateway = await install(page);
      const kinds = () =>
        page
          .locator(".activity-needs-you__row")
          .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-needs-you-kind")));
      const automationKinds = ["automationAttention", "deliveryFailed", "automationResult"];
      await visit(page, gateway, "?view=needs-you");
      await expect.poll(kinds).toEqual(expect.arrayContaining(automationKinds));
      // Opening a conversation saves its agent as the selected one, which a reload restores
      // before the Gateway connection is up.
      await page.goto(`${suite.server.baseUrl}chat/main/roof-repair`);
      await waitForControlUiRoute(page, { routeId: "chat" });
      await visit(page, gateway, "?view=needs-you");
      await expect.poll(kinds).toEqual(expect.arrayContaining(automationKinds));
      const rail = page.locator(".sidebar-rail [data-rail-activity] .sidebar-rail__count");
      await expect.poll(() => rail.textContent()).toBe("6");
    }));

  it.each(widths)(
    "opens each Now row and child line at its conversation or automation at $width px",
    ({ options }) =>
      suite.withPage(options, async ({ page }) => {
        const touch = options.viewport.width < 600;
        const gateway = await install(page);
        await visit(page, gateway, "?view=now");
        const now = page.locator("#activity-live-panel");
        const entry = now.locator(".activity-current-work__entry", {
          has: page.locator(`[data-session-key="${historyKeys.taxes}"]`),
        });
        const back = async () => {
          await page.goBack();
          await waitForControlUiRoute(page, { routeId: "activity", search: "?view=now" });
        };

        await opensSession(page, gateway, historyKeys.taxes, () =>
          press(entry.locator(".activity-current-work__title"), touch),
        );
        await back();
        await opensSession(page, gateway, helperKey, () =>
          press(
            entry.locator(`.activity-current-work__child[data-session-key="${helperKey}"]`),
            touch,
          ),
        );
        await back();
        // A background command runs inside its conversation, so its line opens that conversation.
        await opensSession(page, gateway, historyKeys.taxes, () =>
          press(
            entry.locator(".activity-current-work__child", { hasText: "Background command" }),
            touch,
          ),
        );
        await back();
        // A running automation is work in progress too; it opens on its automation page.
        const backup = now.locator('[data-now-automation="backup"]');
        await showText(backup, "The photo library backed up");
        await press(backup, touch);
        await opensAutomation(page, "?job=backup", "Nightly backup");
      }),
  );

  it.each(widths)(
    "opens Watching rows from anywhere and reaches pause, turn back on and the menu at $width px",
    ({ options }) =>
      suite.withPage(options, async ({ page }) => {
        const touch = options.viewport.width < 600;
        const gateway = await install(page);
        await visit(page, gateway, "?view=watching");
        const row = (id: string) =>
          page.locator(
            `#activity-watching-panel .activity-watching__row[data-automation-id="${id}"]`,
          );
        // The failing and the undelivered automation wait on Needs you instead.
        await expectCount(page.locator("#activity-watching-panel .activity-watching__row")).toBe(
          jobs.length - 2,
        );

        await press(row("backup").locator(".activity-watching__last"), touch);
        await opensAutomation(page, "?job=backup", "Nightly backup");
        await page.goBack();
        await waitForControlUiRoute(page, { routeId: "activity", search: "?view=watching" });

        const updates = async () =>
          (await gateway.getRequests("cron.update")).map((request) => request.params);
        const more = (id: string, name: string) =>
          row(id).getByRole("button", { name: `More actions for ${name}`, exact: true });
        const menu = page.getByRole("menu");
        if (touch) {
          await press(more("price-drops", "Price watch"), touch);
          await press(menu.getByRole("menuitem", { name: "Disable" }), touch);
          await expect
            .poll(updates)
            .toEqual([expect.objectContaining({ id: "price-drops", patch: { enabled: false } })]);
          await press(more("listings", "Listings"), touch);
          await press(menu.getByRole("menuitem", { name: "Turn back on" }), touch);
        } else {
          await press(
            row("price-drops").getByRole("button", { name: "Pause", exact: true }),
            touch,
          );
          await expect
            .poll(updates)
            .toEqual([expect.objectContaining({ id: "price-drops", patch: { enabled: false } })]);
          await press(
            row("listings").getByRole("button", { name: "Turn back on", exact: true }),
            touch,
          );
        }
        await expect
          .poll(async () => (await updates())[1])
          .toEqual(expect.objectContaining({ id: "listings", patch: { enabled: true } }));

        await press(more("price-drops", "Price watch"), touch);
        await press(menu.getByRole("menuitem", { name: "Edit" }), touch);
        await waitForControlUiRoute(page, {
          routeId: "cron",
          search: "?job=price-drops&tab=settings",
        });
        await page.locator("fieldset.cron-editor").waitFor();
      }),
  );

  it.each(widths)(
    "opens History rows from anywhere on the row, switches tabs and opens Now from the pulse at $width px",
    ({ options }) =>
      suite.withPage(options, async ({ page }) => {
        const touch = options.viewport.width < 600;
        const gateway = await install(page);
        await visit(page, gateway, "?view=history");
        const back = async () => {
          await page.goBack();
          await waitForControlUiRoute(page, { routeId: "activity", search: "?view=history" });
        };
        const roof = page
          .locator("openclaw-activity-page .activity-feed__session-row")
          .filter({ has: page.locator(`[data-activity-session="${historyKeys.roof}"]`) });
        await opensSession(page, gateway, historyKeys.roof, () =>
          press(roof.locator(".activity-feed__recap-text"), touch),
        );
        await back();

        const bill = historyRuns[0]!;
        const runKey = `run:${bill.jobId}:${bill.runId}`;
        await press(page.locator(`[data-history-run-summary="${runKey}"] p`), touch);
        await waitForControlUiRoute(page, {
          routeId: "cron",
          search: `?${new URLSearchParams({ job: bill.jobId, run: bill.runId! })}`,
        });
        await page.getByText("Showing the linked run.", { exact: true }).waitFor();
        await back();

        for (const [tab, view] of [
          ["Now", "now"],
          ["Watching", "watching"],
          ["History", "history"],
        ] as const) {
          await press(page.getByRole("tab", { name: tab, exact: true }), touch);
          await waitForControlUiRoute(page, { routeId: "activity", search: `?view=${view}` });
        }

        const running = page.locator('openclaw-activity-page [data-pulse-stat="running"]');
        await expect.poll(() => running.textContent()).toContain("running now");
        await press(running, touch);
        await waitForControlUiRoute(page, { routeId: "activity", search: "?view=now" });
      }),
  );

  it.each(widths)("pages in older background runs with one tap at $width px", ({ options }) =>
    suite.withPage(options, async ({ page }) => {
      const touch = options.viewport.width < 600;
      const many = Array.from({ length: 60 }, (_, index) => {
        const startedAt = historyNow - (index + 1) * 2 * hour;
        return {
          ...historyRuns[1]!,
          runId: `cron-request.brief-${index}`,
          ts: startedAt + 41_000,
          runAtMs: startedAt,
        };
      });
      const gateway = await install(page, many);
      await visit(page, gateway, "?view=history&time=7d&kind=runs");
      await expectCount(page.locator("[data-history-run]")).toBe(49);
      const before = (await gateway.getRequests("cron.runs")).length;
      await press(page.getByRole("button", { name: "Show older background runs" }), touch);
      expect((await gateway.waitForRequest("cron.runs", { after: before })).params).toMatchObject({
        offset: 50,
      });
      await expectCount(page.locator("[data-history-run]")).toBe(60);
    }),
  );

  it.each(widths)(
    "says plainly that nothing is running and lists what just finished at $width px",
    ({ options }) =>
      suite.withPage(options, async ({ page }) => {
        const touch = options.viewport.width < 600;
        await page.clock.setFixedTime(new Date(historyNow));
        const finished = withSession(historyKeys.roof, { status: "done" });
        const gateway = await installHistoryGateway(page, {
          sessions: finished,
          active: [],
          jobs: [
            ...historyJobs,
            cronJob("backup", "backup", {
              displayName: "Nightly backup",
              description: "The photo library backed up",
              state: { lastRunStatus: "ok", lastRunAtMs: at(10 * minute), lastDurationMs: minute },
            }),
          ],
        });
        await page.goto(`${suite.server.baseUrl}activity?view=now`);
        await waitForControlUiRoute(page, { routeId: "activity", search: "?view=now" });
        const now = page.locator("#activity-live-panel");
        await showText(
          now.locator(".activity-current-work__feedback"),
          "Nothing is running right now.",
        );
        const recent = now.getByRole("region", { name: "Just finished", exact: true });
        await expect
          .poll(() =>
            recent
              .locator("[data-just-finished]")
              .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-just-finished"))),
          )
          .toEqual(["backup", historyKeys.roof]);
        // No extra reads: the list comes from the roster and automations already held.
        expect(await gateway.getRequests("cron.runs")).toHaveLength(0);
        await opensSession(page, gateway, historyKeys.roof, () =>
          press(recent.locator(`[data-just-finished="${historyKeys.roof}"]`), touch),
        );
      }),
  );

  it.each(widths)("opens Activity from the rail in one tap at $width px", ({ options }) =>
    suite.withPage(options, async ({ page }) => {
      const touch = options.viewport.width < 600;
      const gateway = await install(page);
      await page.goto(`${suite.server.baseUrl}usage`);
      await waitForControlUiRoute(page, { routeId: "usage" });
      await gateway.emitGatewayEvent("exec.approval.requested", historyApproval);
      const toggle = navigationDrawerToggle(page);
      if (touch) {
        await toggle.tap();
      }
      const activity = page.locator(".sidebar-rail").getByRole("link", { name: /^Activity/ });
      await showText(activity.locator(".sidebar-rail__count"), "6");
      expect(await activity.getAttribute("aria-label")).toBe("Activity, 6 items need you");
      await press(activity, touch);
      await waitForControlUiRoute(page, { routeId: "activity" });
      // Something waits, so a bare Activity link opens Needs you, counting what the rail counts.
      await page.locator("#activity-needs-you-panel").waitFor();
      await showText(page.locator("#activity-mode-tab-needs-you .hub-tab__badge--count"), "6");
      if (touch) {
        expect(await toggle.getAttribute("aria-expanded")).toBe("false");
      }
      // The closed drawer keeps the entry in the page, marked as where you are.
      expect(
        await page.locator(".sidebar-rail [data-rail-activity]").getAttribute("aria-current"),
      ).toBe("page");
    }),
  );
});
