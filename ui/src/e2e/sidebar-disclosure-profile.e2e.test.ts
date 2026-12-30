import type { BrowserContextOptions, Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import type { MockGatewayControls } from "../test-helpers/control-ui-e2e.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import * as support from "./session-management.test-support.ts";

const suite = support.createSessionManagementE2eSuite();
const KEY = "ui.sidebar.disclosure.v1";
const self = [{ id: "profile-sam", name: "Sam Rivera", self: true }];
const brief = { jobId: "morning-brief", title: "Your morning brief" };
const latestKey = "agent:main:dashboard:automation-result-latest";
const earlierKey = "agent:main:dashboard:automation-result-earlier";
const otherKey = "agent:main:dashboard:trip-planning";
const itemTitles = ["Dentist at nine", "Pick up the parcel", "Call the plumber"];
const itemKeys = itemTitles.map((_, index) => "agent:main:dashboard:automation-item-" + index);
const base = Date.parse("2026-12-28T15:00:00Z");
const day = 86_400_000;

const latest = {
  ...sessionRow(latestKey, "Your morning brief, Mon Dec 28", base, { childSessions: itemKeys }),
  createdAt: base,
  createdVia: "cron",
  automationResult: { ...brief, runId: "run-2" },
};
const earlier = {
  ...sessionRow(earlierKey, "Your morning brief, Sun Dec 27", base - day),
  createdAt: base - day,
  createdVia: "cron",
  automationResult: { ...brief, runId: "run-1" },
};
const other = sessionRow(otherKey, "Trip planning", base - 3_600_000);
const items = itemKeys.map((key, index) =>
  sessionRow(key, itemTitles[index]!, base - 1_000 * (index + 1), { spawnedBy: latestKey }),
);

const desktop: BrowserContextOptions = {
  locale: "en-US",
  reducedMotion: "reduce",
  serviceWorkers: "block",
  viewport: { width: 1_320, height: 900 },
};
const phone: BrowserContextOptions = {
  locale: "en-US",
  reducedMotion: "reduce",
  serviceWorkers: "block",
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
};

declare global {
  interface Window {
    sidebarDisclosureStates?: string[];
  }
}

/** Records each aria-expanded state the toggle is drawn in, as the DOM changes. */
function recordToggleStates(key: string) {
  const states: string[] = (window.sidebarDisclosureStates = []);
  const read = () => {
    const toggle = document.querySelector('[data-child-session-toggle="' + key + '"]');
    const state = toggle?.getAttribute("aria-expanded");
    if (state && states.at(-1) !== state) {
      states.push(state);
    }
  };
  new MutationObserver(read).observe(document, {
    attributes: true,
    childList: true,
    subtree: true,
  });
}

function gatewayOptions(options: { profile?: boolean; saved?: unknown }) {
  return {
    sessionKey: otherKey,
    sessions: [latest, earlier, other, ...items],
    featureMethods: [...defaultControlUiFeatureMethods, "users.prefs.get", "users.prefs.set"],
    ...(options.profile === false ? {} : { presenceUsers: self }),
    ...(options.saved
      ? { bootstrapPreferences: { profileId: "profile-sam", entries: { [KEY]: options.saved } } }
      : {}),
    methodResponses: {
      "sessions.list": {
        cases: [
          { match: { spawnedBy: latestKey }, response: support.sessionsListResponse(items) },
          { response: support.sessionsListResponse([latest, earlier, other]) },
        ],
      },
    },
  };
}

function sidebarParts(page: Page) {
  const sidebar = page.locator("aside.sidebar");
  const group = sidebar.locator('[data-session-section="automation:morning-brief"]');
  return {
    sidebar,
    group,
    header: group.locator("button.sidebar-session-group-toggle").first(),
    children: sidebar.locator('[data-child-session-toggle="' + latestKey + '"]'),
    item: (index: number) =>
      sidebar.locator('.sidebar-recent-session[data-session-key="' + itemKeys[index] + '"]'),
    earlierRow: sidebar.locator('.sidebar-recent-session[data-session-key="' + earlierKey + '"]'),
  };
}

async function openSidebar(page: Page, mobile: boolean) {
  if (mobile) {
    await navigationDrawerToggle(page).click();
    await support.waitForMobileSidebarDrawerOpen(page);
  }
}

async function savedValue(gateway: MockGatewayControls, entries: number) {
  let value: unknown;
  await expect
    .poll(async () => {
      const writes = await gateway.getRequests("users.prefs.set");
      const last = writes.at(-1)?.params as { entries?: Record<string, unknown> } | undefined;
      value = last?.entries?.[KEY];
      const open = (value as { open?: Record<string, unknown> } | undefined)?.open;
      return open ? Object.keys(open).length : 0;
    })
    .toBe(entries);
  return value;
}

async function expanded(locator: Locator) {
  return locator.getAttribute("aria-expanded");
}

suite.define(() => {
  it("saves the result group's open chat and Earlier results to the profile, for a reload and a phone", async () => {
    let saved: unknown;
    await suite.withPage(desktop, async ({ page }) => {
      const gateway = await support.installMockGateway(page, gatewayOptions({}));
      const ui = sidebarParts(page);
      await page.goto(support.controlUiSessionUrl(suite.server.baseUrl, otherKey));
      await ui.children.waitFor();
      expect(await expanded(ui.children)).toBe("false");
      expect(await ui.earlierRow.count()).toBe(0);
      await support.captureUiProof(suite, page, "disclosure-desktop-default.png");

      await ui.children.click();
      await ui.item(0).waitFor();
      await ui.group.getByRole("button", { name: "Earlier" }).click();
      await ui.earlierRow.waitFor();
      saved = await savedValue(gateway, 2);
      // Opaque ids and booleans only: no key, title or automation name.
      const text = JSON.stringify(saved);
      for (const content of ["morning", "brief", "Dentist", "dashboard", "automation"]) {
        expect(text).not.toContain(content);
      }
      await support.captureUiProof(suite, page, "disclosure-desktop-opened.png");

      // The reload renders the saved state from the device's own copy: every state the
      // toggle is drawn in, from the first, is open, so it never shows collapsed first.
      await page.addInitScript(recordToggleStates, latestKey);
      await page.reload();
      await ui.item(2).waitFor();
      await ui.earlierRow.waitFor();
      expect(await page.evaluate(() => window.sidebarDisclosureStates)).toEqual(["true"]);
      // The profile is still read after the first screen, to apply another device's change.
      await expect
        .poll(async () =>
          (await gateway.getRequests("users.prefs.get")).some((read) =>
            JSON.stringify(read.params).includes(KEY),
          ),
        )
        .toBe(true);
      expect(await expanded(ui.children)).toBe("true");
    });

    // Another device signed in to the same profile: a phone with nothing stored locally.
    await suite.withPage(phone, async ({ page }) => {
      await support.installMockGateway(page, gatewayOptions({ saved }));
      const ui = sidebarParts(page);
      await page.goto(support.controlUiSessionUrl(suite.server.baseUrl, otherKey));
      await openSidebar(page, true);
      await ui.children.waitFor();
      await expect.poll(() => expanded(ui.children)).toBe("true");
      await ui.item(0).waitFor();
      await ui.earlierRow.waitFor();
      await support.captureUiProof(suite, page, "disclosure-phone-second-device.png");
    });
  });

  it("carries a group closed on the phone to the desktop", async () => {
    let saved: unknown;
    await suite.withPage(phone, async ({ page }) => {
      const gateway = await support.installMockGateway(page, gatewayOptions({}));
      const ui = sidebarParts(page);
      await page.goto(support.controlUiSessionUrl(suite.server.baseUrl, otherKey));
      await openSidebar(page, true);
      await ui.children.waitFor();
      expect(await expanded(ui.header)).toBe("true");
      await ui.header.click();
      await expect.poll(() => expanded(ui.header)).toBe("false");
      expect(await ui.children.count()).toBe(0);
      saved = await savedValue(gateway, 1);
      await page.reload();
      await openSidebar(page, true);
      await ui.header.waitFor();
      expect(await expanded(ui.header)).toBe("false");
    });
    await suite.withPage(desktop, async ({ page }) => {
      await support.installMockGateway(page, gatewayOptions({ saved }));
      const ui = sidebarParts(page);
      await page.goto(support.controlUiSessionUrl(suite.server.baseUrl, otherKey));
      await ui.header.waitFor();
      await expect.poll(() => expanded(ui.header)).toBe("false");
      expect(await ui.children.count()).toBe(0);
    });
  });

  it("keeps choices on the device when the connection has no profile", async () => {
    await suite.withPage(phone, async ({ page }) => {
      const gateway = await support.installMockGateway(page, gatewayOptions({ profile: false }));
      const ui = sidebarParts(page);
      await page.goto(support.controlUiSessionUrl(suite.server.baseUrl, otherKey));
      await openSidebar(page, true);
      await ui.children.waitFor();
      await ui.children.click();
      await ui.item(0).waitFor();
      await ui.header.click();
      await expect.poll(() => expanded(ui.header)).toBe("false");
      await page.reload();
      await openSidebar(page, true);
      await ui.header.waitFor();
      expect(await expanded(ui.header)).toBe("false");
      await ui.header.click();
      await ui.item(0).waitFor();
      expect(await expanded(ui.children)).toBe("true");
      expect(await gateway.getRequests("users.prefs.set")).toHaveLength(0);
    });
  });
});
