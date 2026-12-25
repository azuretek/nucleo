// @vitest-environment node
import type { RouteLocation } from "@openclaw/uirouter";
import { expect, it } from "vitest";
import { routeIdFromPath } from "../../app-route-paths.ts";
import { createRouteLoaderOptions } from "../../test-helpers/route-loader-options.ts";
import { resolveCronRouteData } from "./route-model.ts";
import { page } from "./route.tsx";

const context = {
  basePath: "/ui",
  gateway: { snapshot: { client: null } },
  agentSelection: { state: { scopeId: null } },
} as unknown as Parameters<NonNullable<typeof page.loader>>[0];

function load(pathname: string, search: string) {
  const location = { pathname, search, hash: "" } satisfies RouteLocation;
  return page.loader?.(context, createRouteLoaderOptions(location, search));
}

it.each(["/ui/automations", "/ui/cron"])("sends %s to the Watching tab of Activity", (pathname) => {
  expect(routeIdFromPath(pathname, "/ui")).toBe("cron");
  expect(load(pathname, "")).toEqual({
    type: "redirect",
    location: { pathname: "/ui/activity", search: "?view=watching", hash: "" },
  });
});

it.each([
  ["?job=job-bills", { jobId: "job-bills", runId: null }],
  [
    "?job=job-bills&run=cron%3Ajob-bills%3A123",
    { jobId: "job-bills", runId: "cron:job-bills:123" },
  ],
  ["?job=job-bills&tab=settings", { jobId: "job-bills", runId: null, settings: true }],
  ["?job=job-bills&clone", { jobId: "job-bills", runId: null, clone: true }],
  ["?new", { jobId: null, runId: null, create: true }],
  ["?activity", { jobId: null, runId: null, activity: true }],
])("keeps the automation link %s on the automation page", (search, expected) => {
  const loaded = load("/ui/automations", search);
  expect(loaded).toBe(search);
  expect(resolveCronRouteData(search)).toEqual(expected);
});
