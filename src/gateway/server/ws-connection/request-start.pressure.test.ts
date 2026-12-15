import { describe, expect, it } from "vitest";
import {
  describeGatewayRequestStartPressure,
  scheduleGatewayRequestStart,
} from "./request-start.js";

describe("gateway request start pressure", () => {
  it("reports how full the waiting budgets are, for the refused-start log line", async () => {
    expect(describeGatewayRequestStartPressure()).toBe(
      `work=0/256 workBytes=0/${50 * 1024 * 1024} control=0/1024 pending=0`,
    );
    // The first start is granted by the active scheduler; the next ones wait in the budget.
    const starts = [1, 2, 3].map((n) =>
      scheduleGatewayRequestStart(100, { method: "chat.send", params: {} }, `conn-${n}`),
    );
    expect(starts.every((start) => start !== null)).toBe(true);
    expect(describeGatewayRequestStartPressure()).toBe(
      `work=2/256 workBytes=200/${50 * 1024 * 1024} control=0/1024 pending=2`,
    );
    await Promise.all(starts.filter((start) => start !== null));
    expect(describeGatewayRequestStartPressure()).toContain("work=0/256");
    expect(describeGatewayRequestStartPressure()).toContain("pending=0");
  });
});
