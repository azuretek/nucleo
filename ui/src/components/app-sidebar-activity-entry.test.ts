/* @vitest-environment jsdom */

import { expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import {
  DEFAULT_SIDEBAR_ENTRIES,
  normalizeSidebarEntries,
  parseSidebarEntry,
  SIDEBAR_NAV_ROUTES,
} from "../app-navigation.ts";
import type { ExecApprovalRequest } from "../app/exec-approval.ts";
import "../test-helpers/app-sidebar-suite.ts";
import { selectSidebarView } from "../test-helpers/app-sidebar-setup.ts";
import {
  createGatewayHarness,
  createSessionsHarness,
  mountSidebar,
} from "../test-helpers/app-sidebar.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";

const approval = {
  id: "approval-quote",
  kind: "exec",
  request: { command: "send-quote --to roofer", sessionKey: "agent:main:main" },
  createdAtMs: 1_800_000_000_000,
  expiresAtMs: 1_800_000_060_000,
} as ExecApprovalRequest;

it("has no separate Automations entry; saved Automations pins are dropped", () => {
  expect(SIDEBAR_NAV_ROUTES).not.toContain("cron");
  expect(DEFAULT_SIDEBAR_ENTRIES).not.toContain("route:cron");
  expect(parseSidebarEntry("route:cron")).toBeNull();
  expect(normalizeSidebarEntries(["route:cron", "route:usage"])).toEqual(["route:usage"]);
});

it("shows no Automations pin and no automation dot in the rail", async () => {
  const gateway = createGatewayHarness({} as GatewayBrowserClient);
  const { sidebar } = await mountSidebar(
    gateway.gateway,
    createSessionsHarness("main", []).sessions,
  );
  sidebar.connected = true;
  await sidebar.updateComplete;
  expect(sidebar.querySelector('[data-sidebar-entry="route:cron"]')).toBeNull();
  expect(sidebar.querySelector(".sidebar-rail a[href$='/automations']")).toBeNull();
  expect(sidebar.querySelector(".sidebar-rail .sidebar-automations__failed")).toBeNull();
});

it("shows the Needs you count on the Activity entry", async () => {
  const gateway = createGatewayHarness({} as GatewayBrowserClient);
  const { sidebar } = await mountSidebar(
    gateway.gateway,
    createSessionsHarness("main", []).sessions,
    "panel",
    null,
    [approval],
  );
  sidebar.connected = true;
  await selectSidebarView(sidebar, "online");
  await sidebar.updateComplete;
  await vi.dynamicImportSettled();
  const entry = () =>
    sidebar.querySelector<HTMLAnchorElement>(".sidebar-online__overview a[href='/activity']");
  await waitForSolid(() =>
    expect(entry()?.querySelector(".nav-item__count")?.textContent).toBe("1"),
  );
  expect(entry()?.getAttribute("aria-description")).toBe("1 item needs you");
});

it("shows the Needs you count on the rail's People button while the People view is closed", async () => {
  const gateway = createGatewayHarness({} as GatewayBrowserClient);
  const { sidebar } = await mountSidebar(
    gateway.gateway,
    createSessionsHarness("main", []).sessions,
    "panel",
    null,
    [approval],
  );
  sidebar.connected = true;
  await sidebar.updateComplete;
  await vi.dynamicImportSettled();
  const people = () =>
    sidebar.querySelector<HTMLButtonElement>('.sidebar-rail [data-navigation-view="online"]');
  await waitForSolid(() =>
    expect(people()?.querySelector(".sidebar-rail__count")?.textContent).toBe("1"),
  );
  expect(people()?.getAttribute("aria-label")).toBe("People, 1 item needs you");
  expect(people()?.getAttribute("aria-pressed")).toBe("false");
  expect(sidebar.querySelector(".sidebar-online__overview")).toBeNull();
});

it("labels the rail's People button by name alone when nothing needs you", async () => {
  const gateway = createGatewayHarness({} as GatewayBrowserClient);
  const { sidebar } = await mountSidebar(
    gateway.gateway,
    createSessionsHarness("main", []).sessions,
  );
  sidebar.connected = true;
  await sidebar.updateComplete;
  await vi.dynamicImportSettled();
  const people = sidebar.querySelector<HTMLButtonElement>(
    '.sidebar-rail [data-navigation-view="online"]',
  );
  expect(people?.getAttribute("aria-label")).toBe("People");
  expect(people?.querySelector(".sidebar-rail__count")).toBeNull();
});
