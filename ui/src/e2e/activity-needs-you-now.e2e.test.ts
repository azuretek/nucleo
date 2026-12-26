import { writeFile } from "node:fs/promises";
import path from "node:path";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { installMockGateway, waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import type { ControlUiSessionFixture } from "../test-helpers/control-ui-session-fixtures.ts";
import { cronListResponseFixture } from "../test-helpers/cron.ts";
import { expectAttribute, expectCount, showText } from "./activity-assertions.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { cronJob, cronList, cronSidebarFeatureMethods } from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Activity Needs you and Now mocked Gateway E2E",
  startServerBeforeBrowser: true,
  unavailableMessage: (executable) => `Playwright Chromium is unavailable at ${executable}`,
});

const now = Date.now();
const listing = (sessions: object[]) => ({
  ts: now,
  path: "",
  count: sessions.length,
  totalCount: sessions.length,
  hasMore: false,
  sessions,
  defaults: { model: null, modelProvider: null, contextTokens: null },
});
const session = (key: string, label: string, overrides: object = {}) => ({
  key: `agent:main:${key}`,
  agentId: "main",
  kind: "direct",
  sessionId: `session-${key}`,
  updatedAt: now - 60_000,
  label,
  ...overrides,
});
const taxes = session("taxes", "Quarterly taxes prep", { status: "done", hasActiveRun: false });
const helper = session("subagent:receipts", "Helper: categorize receipts", {
  spawnedBy: "agent:main:taxes",
  hasActiveRun: true,
  status: "running",
  activeRunIds: ["run-receipts"],
});
const printer = session("printer", "Fix the printer queue", {
  hasActiveRun: true,
  status: "running",
  activeRunIds: ["run-printer"],
  backgroundProcessCount: 1,
});
const ledger = session("ledger", "Export the ledger", {
  status: "done",
  hasActiveRun: false,
  backgroundProcessCount: 1,
});
const brief = session("brief", "Morning brief draft", {
  hasActiveRun: true,
  status: "queued",
  activeRunIds: ["run-brief"],
});
const roof = session("roof", "Roof repair", {
  status: "done",
  hasActiveRun: false,
  providerReview: {
    id: "review-roof",
    runId: "run-roof",
    explanation: "The provider paused this reply for review.",
    canContinue: true,
  },
});
const active = [helper, printer, brief];
const roster = [taxes, helper, printer, ledger, brief, roof];
const moreWork = (
  [
    ["camping", "Plan the camping trip"],
    ["forms", "School forms"],
    ["groceries", "Weekly grocery order"],
    ["dentist", "Book the dentist"],
  ] satisfies [string, string][]
).map(([key, label]) =>
  session(key, label, { hasActiveRun: true, status: "running", activeRunIds: [`run-${key}`] }),
);

const automations = cronListResponseFixture(
  cronList(
    [
      cronJob("bill-watch", "Bill watch", {
        description: "The electric bill going up",
        state: {
          lastRunStatus: "error",
          lastError: "Login rejected",
          lastRunAtMs: now - 3_600_000,
        },
      }),
      cronJob("morning-brief", "Your day, every morning", {
        state: {
          lastRunStatus: "ok",
          lastRunAtMs: now - 7_200_000,
          lastDeliveryStatus: "not-delivered",
          lastDeliveryError: "Messages channel offline",
        },
      }),
      cronJob("price-drops", "Price drops on things you bought", {
        state: {
          lastRunStatus: "ok",
          lastRunAtMs: now - 600_000,
          lastMeaningfulResult: {
            outcome: "done",
            summary: "One refund is possible",
            atMs: now - 600_000,
          },
        },
      }),
      cronJob("budget", "The budget staying balanced", { state: { lastRunStatus: "ok" } }),
    ],
    "needs-you-1",
  ),
);

const taxesPlan = {
  card: {
    sessionKey: "agent:main:taxes",
    revision: 3,
    updatedAt: now - 120_000,
    steps: [
      { step: "Gather the bank statements", status: "completed" },
      { step: "Sort receipts by month", status: "completed" },
      { step: "Match transactions to receipts", status: "in_progress" },
      { step: "Draft the summary", status: "pending" },
    ],
  },
};

const question = {
  id: "question-camping",
  questions: [
    {
      questionId: "weekend",
      header: "Camping",
      question: "Which weekend for the camping trip?",
      options: [
        { label: "First weekend", value: "first" },
        { label: "Second weekend", value: "second" },
      ],
    },
  ],
  agentId: "main",
  sessionKey: "agent:main:camping",
  createdAtMs: now - 3_600_000,
  expiresAtMs: now + 3_600_000,
  status: "pending",
};

async function openActivity(
  page: Page,
  search: string,
  waiting = true,
  extra: ControlUiSessionFixture[] = [],
) {
  const gateway = await installMockGateway(page, {
    sessions: [...roster, ...extra],
    featureMethods: [...cronSidebarFeatureMethods, "question.list", "progressCard.get"],
    methodResponses: {
      "sessions.list": {
        cases: [
          { match: { activeOnly: true }, response: listing([...active, ...extra]) },
          {
            match: {},
            response: listing([...(waiting ? roster : [taxes, helper, printer, brief]), ...extra]),
          },
        ],
      },
      "question.list": { questions: waiting ? [question] : [] },
      "progressCard.get": {
        cases: [
          { match: { sessionKey: "agent:main:taxes" }, response: taxesPlan },
          { response: { card: null } },
        ],
      },
      "cron.list": waiting
        ? automations
        : cronListResponseFixture(
            cronList([cronJob("budget", "Budget", { state: { lastRunStatus: "ok" } })], "quiet-1"),
          ),
    },
  });
  await page.goto(`${suite.server.baseUrl}activity${search}`);
  await waitForControlUiRoute(page, { routeId: "activity", search });
  if (waiting) {
    await gateway.emitGatewayEvent("exec.approval.requested", {
      id: "approval-quote",
      createdAtMs: now - 720_000,
      expiresAtMs: now + 3_600_000,
      request: {
        command: "send-quote --to roofer",
        agentId: "main",
        sessionKey: "agent:main:roof",
      },
    });
  }
  return gateway;
}

async function capture(page: Page, name: string) {
  await writeFile(
    path.join(suite.artifactDir, `${name}.png`),
    await page.screenshot({ animations: "disabled", caret: "hide" }),
  );
}

suite.define(() => {
  it("lists one Needs you row per waiting kind, each opening its source, above the Now tab", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 1320, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await openActivity(page, "?view=now");
        const needsYou = page.getByRole("region", { name: "Needs you", exact: true });
        const rows = needsYou.locator(".activity-needs-you__row");
        const kind = (name: string) => needsYou.locator(`[data-needs-you-kind="${name}"]`);
        await expectCount(rows).toBe(6);
        await gateway.waitForRequest("question.list");
        const links = await rows.evaluateAll((items) =>
          items.map((item) => [
            item.getAttribute("data-needs-you-kind"),
            item.querySelector("a")?.getAttribute("href"),
          ]),
        );
        expect(links).toEqual([
          ["approval", "/approve/approval-quote"],
          ["question", "/ask/question-camping"],
          ["sessionReview", "/chat/main/roof"],
          ["automationAttention", "/automations?job=bill-watch"],
          ["deliveryFailed", "/automations?job=morning-brief"],
          ["automationResult", "/automations?job=price-drops"],
        ]);
        // Needs you adds one question.list; its automation read joins the shell's scoped inventory.
        expect(await gateway.getRequests("question.list")).toHaveLength(1);
        expect(await gateway.getRequests("cron.list", { compact: true })).toHaveLength(1);
        await showText(kind("approval"), "send-quote --to roofer");
        await showText(kind("question"), "Which weekend for the camping trip?");
        await showText(kind("sessionReview"), "The provider paused this reply for review.");
        await showText(kind("automationAttention"), "Login rejected");
        // An automation row is titled as on Watching: description, else display name, else name.
        expect(
          await rows
            .locator(".activity-needs-you__title")
            .evaluateAll((titles) => titles.slice(3).map((title) => title.textContent)),
        ).toEqual([
          "The electric bill going up",
          "Your day, every morning",
          "Price drops on things you bought",
        ]);

        const current = page.getByRole("region", { name: "Active sessions", exact: true });
        const parent = current.locator(
          '.activity-current-work__row[data-session-key="agent:main:taxes"]',
        );
        await showText(parent, "Quarterly taxes prep");
        await expectAttribute(parent, "data-now-state").toBe("waiting-children");
        await showText(parent, "Waiting on helpers");
        await showText(parent, "Match transactions to receipts");
        const bar = parent.getByRole("progressbar", { name: "Plan progress" });
        await expectAttribute(bar, "aria-valuenow").toBe("2");
        await expectAttribute(bar, "aria-valuemax").toBe("4");
        await expectAttribute(bar, "aria-valuetext").toBe("2 of 4 completed");
        expect(
          await bar
            .locator(".activity-current-work__bar-fill")
            .evaluate(
              (fill) => fill.getBoundingClientRect().width / fill.parentElement!.clientWidth,
            ),
        ).toBeCloseTo(0.5, 2);
        await expectCount(
          current.locator('[data-session-key="agent:main:printer"] [role="progressbar"]'),
        ).toBe(0);
        const planReads = async () =>
          (await gateway.getRequests("progressCard.get")).map((read) => read.params);
        await expect
          .poll(
            async () =>
              new Set((await planReads()).map((params) => asNullableRecord(params)?.sessionKey)),
          )
          .toEqual(
            new Set([
              "agent:main:taxes",
              "agent:main:printer",
              "agent:main:ledger",
              "agent:main:brief",
            ]),
          );
        expect(await planReads()).toHaveLength(4);
        const entry = current.locator(".activity-current-work__entry", {
          has: page.locator('[data-session-key="agent:main:taxes"]'),
        });
        await showText(
          entry.locator(".activity-current-work__child"),
          "Helper: categorize receipts",
        );
        await expectAttribute(
          current.locator('.activity-current-work__row[data-session-key="agent:main:ledger"]'),
          "data-now-state",
        ).toBe("waiting-background");
        await showText(
          current.locator(".activity-current-work__entry", {
            has: page.locator('[data-session-key="agent:main:printer"]'),
          }),
          "Background command",
        );
        await expectCount(current.locator(".activity-current-work__row")).toBe(4);
        await capture(page, "desktop-1320-now");

        await kind("automationAttention").getByRole("link").click();
        await waitForControlUiRoute(page, { routeId: "cron", search: "?job=bill-watch" });
        await page.goBack();
        await expectCount(rows).toBe(6);

        await page.getByRole("tab", { name: "Watching", exact: true }).click();
        await waitForControlUiRoute(page, { routeId: "activity", search: "?view=watching" });
        await expectAttribute(
          needsYou.locator(".activity-needs-you__header"),
          "aria-expanded",
        ).toBe("false");
        await expectCount(rows).toBe(0);
        await showText(page.locator("#activity-watching-panel"), "Bill watch");
        await page.getByRole("tab", { name: "History", exact: true }).click();
        await waitForControlUiRoute(page, { routeId: "activity", search: "?view=history" });
        await needsYou.locator(".activity-needs-you__header").click();
        await expectCount(rows).toBe(6);
      },
    );
  });

  it("bounds Needs you to about three rows that scroll inside it, reachable by keyboard", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 1320, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        await openActivity(page, "?view=now");
        const needsYou = page.getByRole("region", { name: "Needs you", exact: true });
        const header = needsYou.locator(".activity-needs-you__header");
        const list = needsYou.locator(".activity-needs-you__rows");
        await expectCount(list.locator(".activity-needs-you__row")).toBe(6);
        const bound = await list.evaluate((element) => {
          const rows = [...element.children].map((row) => row.getBoundingClientRect().height);
          return {
            visibleRows:
              element.clientHeight / (rows.reduce((sum, height) => sum + height) / rows.length),
            overflow: element.scrollHeight - element.clientHeight,
          };
        });
        expect(bound.visibleRows).toBeGreaterThan(2.5);
        expect(bound.visibleRows).toBeLessThan(3.5);
        expect(bound.overflow).toBeGreaterThan(0);
        const headerTop = (await header.boundingBox())!.y;
        const tabsTop = (await page.getByRole("tab", { name: "Now", exact: true }).boundingBox())!
          .y;

        await header.focus();
        const stops = await list.locator("a, button").count();
        for (let step = 0; step < stops; step += 1) {
          await page.keyboard.press("Tab");
        }
        const last = needsYou.locator('[data-needs-you-kind="automationResult"] a');
        await expect
          .poll(() => last.evaluate((link) => link === document.activeElement))
          .toBe(true);
        const focus = await last.evaluate((link) => {
          const scroller = link.closest(".activity-needs-you__rows")!;
          const inner = link.getBoundingClientRect();
          const outer = scroller.getBoundingClientRect();
          return {
            scrolled: scroller.scrollTop > 0,
            inside: inner.top >= outer.top && inner.bottom <= outer.bottom,
            ring: getComputedStyle(link).outlineStyle,
            ringRoom: outer.right - inner.right,
          };
        });
        expect(focus).toMatchObject({ scrolled: true, inside: true, ring: "solid" });
        expect(focus.ringRoom).toBeGreaterThanOrEqual(4);
        await expectAttribute(header, "aria-expanded").toBe("true");
        expect((await header.boundingBox())!.y).toBe(headerTop);
        expect((await page.getByRole("tab", { name: "Now", exact: true }).boundingBox())!.y).toBe(
          tabsTop,
        );
        await capture(page, "desktop-1320-needs-you-scrolled");
      },
    );
  });

  it("folds Needs you to one line after a scroll at phone width", async () => {
    await suite.withPage(
      {
        locale: "en-US",
        viewport: { width: 390, height: 844 },
        serviceWorkers: "block",
        hasTouch: true,
      },
      async ({ page }) => {
        await openActivity(page, "?view=now", true, moreWork);
        const needsYou = page.getByRole("region", { name: "Needs you", exact: true });
        const rows = needsYou.locator(".activity-needs-you__row");
        await expectCount(rows).toBe(6);
        await showText(
          page.getByRole("region", { name: "Active sessions", exact: true }),
          "Book the dentist",
        );
        const visibleRows = await needsYou
          .locator(".activity-needs-you__rows")
          .evaluate((element) => {
            const heights = [...element.children].map((row) => row.getBoundingClientRect().height);
            return (
              element.clientHeight /
              (heights.reduce((sum, height) => sum + height) / heights.length)
            );
          });
        expect(visibleRows).toBeGreaterThan(1.5);
        expect(visibleRows).toBeLessThan(2.5);
        await capture(page, "phone-390-now");
        await page.locator("openclaw-activity-page").evaluate((element) => {
          let scroller: Element | null = element.querySelector(".activity-current-work");
          while (scroller && scroller.scrollHeight <= scroller.clientHeight) {
            scroller = scroller.parentElement;
          }
          (scroller ?? document.scrollingElement)?.scrollBy(0, 200);
          (scroller ?? document.scrollingElement)?.dispatchEvent(new Event("scroll"));
        });
        await expectAttribute(
          needsYou.locator(".activity-needs-you__header"),
          "aria-expanded",
        ).toBe("false");
        await expectCount(rows).toBe(0);
        await capture(page, "phone-390-collapsed");
      },
    );
  });

  it("leaves Needs you out when nothing waits", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 1320, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await openActivity(page, "?view=now", false);
        await gateway.waitForRequest("question.list");
        await gateway.waitForRequest("cron.list", { match: { compact: true } });
        await showText(
          page.getByRole("region", { name: "Active sessions", exact: true }),
          "Morning brief draft",
        );
        expect(await page.locator(".activity-needs-you").count()).toBe(0);
      },
    );
  });
});
