import { describe, expect, it } from "vitest";
import { APP_ROUTE_IDS } from "../app-route-paths.ts";
import { ROUTE_FIRST_SCREEN_CALLS, routeCallBudgetViolations } from "./route-first-screen-calls.ts";

describe("route first-screen calls", () => {
  it("declares a first screen for every route", () => {
    expect(Object.keys(ROUTE_FIRST_SCREEN_CALLS).toSorted()).toEqual([...APP_ROUTE_IDS].toSorted());
    for (const routeId of APP_ROUTE_IDS) {
      expect(ROUTE_FIRST_SCREEN_CALLS[routeId], routeId).toContain("connect");
    }
  });

  it("names undeclared methods and calls repeated with the same parameters", () => {
    expect(
      routeCallBudgetViolations(
        ["connect", "sessions.list", "config.get"],
        [
          { method: "connect", params: { nonce: "a" } },
          { method: "connect", params: { nonce: "b" } },
          { method: "sessions.list", params: { limit: 50, agentId: "main" } },
          { method: "sessions.list", params: { agentId: "main", limit: 50 } },
          { method: "sessions.list", params: { agentId: "main", limit: 50, involvingMe: true } },
          { method: "cron.list", params: {} },
          { method: "config.get", params: {} },
        ],
      ),
    ).toEqual({
      undeclared: ["cron.list"],
      duplicates: ["connect", 'sessions.list {"agentId":"main","limit":50}'],
    });
  });

  it("tolerates only the repeats a route names as known", () => {
    const calls = [
      { method: "update.status", params: {} },
      { method: "update.status", params: {} },
      { method: "config.get", params: {} },
      { method: "config.get", params: {} },
    ];
    expect(
      routeCallBudgetViolations(["update.status", "config.get"], calls, ["update.status"]),
    ).toEqual({ undeclared: [], duplicates: ["config.get {}"] });
  });
});
