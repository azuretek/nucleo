import { writeFile } from "node:fs/promises";
import path from "node:path";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { installMockGateway, waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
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
            outcome: "needs_attention",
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

async function openActivity(page: Page, search: string, waiting = true) {
  const gateway = await installMockGateway(page, {
    sessions: roster,
    featureMethods: [...cronSidebarFeatureMethods, "question.list", "progressCard.get"],
    methodResponses: {
      "sessions.list": {
        cases: [
          { match: { activeOnly: true }, response: listing(active) },
          {
            match: {},
            response: listing(waiting ? roster : [taxes, helper, printer, brief]),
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
  it("groups each waiting item on the Needs you tab, each opening its source, beside Now and Watching", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 1320, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await openActivity(page, "?view=needs-you");
        const panel = page.locator("#activity-needs-you-panel");
        const rows = panel.locator(".activity-needs-you__row");
        const kind = (name: string) => panel.locator(`[data-needs-you-kind="${name}"]`);
        await expectCount(rows).toBe(6);
        await gateway.waitForRequest("question.list");
        expect(
          await panel
            .locator("[data-needs-you-group]")
            .evaluateAll((groups) =>
              groups.map((group) => [
                group.getAttribute("data-needs-you-group"),
                group.querySelector("h3")?.textContent,
                [...group.querySelectorAll(".activity-needs-you__row")].map((row) => [
                  row.getAttribute("data-needs-you-kind"),
                  row.querySelector("a")?.getAttribute("href"),
                ]),
              ]),
            ),
        ).toEqual([
          [
            "decisions",
            "Decisions",
            [
              ["approval", "/approve/approval-quote"],
              ["question", "/ask/question-camping"],
            ],
          ],
          [
            "automations",
            "Automations",
            [
              ["automationAttention", "/automations?job=bill-watch"],
              ["deliveryFailed", "/automations?job=morning-brief"],
              ["automationResult", "/automations?job=price-drops"],
            ],
          ],
          ["conversations", "Conversations", [["sessionReview", "/chat/main/roof"]]],
        ]);
        await showText(page.locator("#activity-mode-tab-needs-you .hub-tab__badge--count"), "6");
        // Needs you adds one question.list; its automation read joins the shell's scoped inventory.
        expect(await gateway.getRequests("question.list")).toHaveLength(1);
        expect(await gateway.getRequests("cron.list", { compact: true })).toHaveLength(1);
        await showText(kind("approval"), "send-quote --to roofer");
        await showText(kind("question"), "Which weekend for the camping trip?");
        await showText(kind("sessionReview"), "The provider paused this reply for review.");
        await showText(kind("automationAttention"), "Login rejected");
        // An automation row is titled as on Watching: description, else display name, else name.
        expect(
          await panel
            .locator('[data-needs-you-group="automations"] .activity-needs-you__title')
            .allTextContents(),
        ).toEqual([
          "The electric bill going up",
          "Your day, every morning",
          "Price drops on things you bought",
        ]);
        await capture(page, "desktop-1320-needs-you");

        await kind("automationAttention").getByRole("link").click();
        await waitForControlUiRoute(page, { routeId: "cron", search: "?job=bill-watch" });
        await page.goBack();
        await expectCount(rows).toBe(6);

        await page.getByRole("tab", { name: /^Now/ }).click();
        await waitForControlUiRoute(page, { routeId: "activity", search: "?view=now" });
        await expectCount(page.locator(".activity-needs-you__row")).toBe(0);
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

        await page.getByRole("tab", { name: "Watching", exact: true }).click();
        await waitForControlUiRoute(page, { routeId: "activity", search: "?view=watching" });
        const watching = page.locator("#activity-watching-panel");
        await showText(watching, "The budget staying balanced");
        expect(
          await watching
            .locator(".activity-watching__row")
            .evaluateAll((items) => items.map((item) => item.getAttribute("data-automation-id"))),
        ).toEqual(["price-drops", "budget"]);
        await expectCount(page.locator(".activity-needs-you__row")).toBe(0);
      },
    );
  });

  for (const viewport of [
    { width: 1320, height: 900 },
    { width: 390, height: 844 },
  ]) {
    const touch = viewport.width < 600;
    const options = {
      locale: "en-US",
      viewport,
      serviceWorkers: "block" as const,
      ...(touch ? { isMobile: true, hasTouch: true } : {}),
    };
    const name = (view: string) => `${touch ? "phone" : "desktop"}-${viewport.width}-${view}`;
    const selected = (page: Page) =>
      page.locator('.activity-mode-tabs [role="tab"][aria-selected="true"]');

    it(`opens a bare Activity link on Needs you when something waits at ${viewport.width} px`, async () => {
      await suite.withPage(options, async ({ page }) => {
        await openActivity(page, "");
        await expectCount(page.locator("#activity-needs-you-panel .activity-needs-you__row")).toBe(
          6,
        );
        await expectAttribute(page.locator("#activity-mode-tab-needs-you"), "aria-selected").toBe(
          "true",
        );
        expect(await selected(page).count()).toBe(1);
        expect(new URL(page.url()).search).toBe("");
        await expectCount(page.locator("#activity-live-panel")).toBe(0);
        await capture(page, name("landing-needs-you"));
      });
    });

    it(`opens a bare Activity link on Now when nothing waits at ${viewport.width} px`, async () => {
      await suite.withPage(options, async ({ page }) => {
        const gateway = await openActivity(page, "", false);
        await gateway.waitForRequest("question.list");
        await gateway.waitForRequest("cron.list", { match: { compact: true } });
        await showText(
          page.getByRole("region", { name: "Active sessions", exact: true }),
          "Morning brief draft",
        );
        expect(await selected(page).textContent()).toBe("Now");
        await expectCount(page.locator(".activity-mode-tabs .hub-tab__badge--count")).toBe(0);
        await capture(page, name("landing-now"));
      });
    });

    it(`keeps a ?view= link on its tab while something waits at ${viewport.width} px`, async () => {
      await suite.withPage(options, async ({ page }) => {
        await openActivity(page, "?view=now");
        await showText(page.locator("#activity-mode-tab-needs-you .hub-tab__badge--count"), "6");
        await showText(
          page.getByRole("region", { name: "Active sessions", exact: true }),
          "Quarterly taxes prep",
        );
        expect(await selected(page).textContent()).toBe("Now");
        await expectCount(page.locator(".activity-needs-you__row")).toBe(0);
      });
    });

    it(`says plainly that nothing needs you, with a link to Now, at ${viewport.width} px`, async () => {
      await suite.withPage(options, async ({ page }) => {
        const gateway = await openActivity(page, "?view=needs-you", false);
        await gateway.waitForRequest("question.list");
        const empty = page.locator("#activity-needs-you-panel .activity-needs-you__empty");
        await expect.poll(() => empty.textContent()).toContain("Nothing needs you right now.");
        await expectCount(page.locator(".activity-needs-you__row")).toBe(0);
        await capture(page, name("needs-you-empty"));
        const link = empty.getByRole("link", { name: "See what is running" });
        await (touch ? link.tap() : link.click());
        await waitForControlUiRoute(page, { routeId: "activity", search: "?view=now" });
        await showText(
          page.getByRole("region", { name: "Active sessions", exact: true }),
          "Morning brief draft",
        );
      });
    });
  }
});
