import { describe, expect, it } from "vitest";
import {
  describeGatewayRequestStartPressure,
  scheduleGatewayRequestStart,
} from "./request-start.js";

const MAX_WORK_BYTES = 50 * 1024 * 1024;
const MAX_CONTROL_BYTES = 1024 * 1024;

describe("gateway request start pressure", () => {
  it("reports how full the waiting budgets are, for the refused-start log line", async () => {
    expect(describeGatewayRequestStartPressure()).toBe(
      `work=0/1024 workBytes=0/${MAX_WORK_BYTES} control=0/1024 controlBytes=0/${MAX_CONTROL_BYTES} pending=0`,
    );
    const starts = [1, 2, 3].map(() =>
      scheduleGatewayRequestStart(
        100,
        { method: "chat.send", params: {} },
        "conn-1",
        Promise.resolve(),
      ),
    );
    // A null start was refused outright; every one of these must be admitted and waiting.
    const scheduled = starts.filter((start): start is Promise<void> => start !== null);
    expect(scheduled).toHaveLength(starts.length);
    // Every start that is still waiting counts against the budget the refusal is judged by.
    const waiting = describeGatewayRequestStartPressure("conn-1");
    const count = Number(/^work=(\d+)\//.exec(waiting)?.[1]);
    expect(count).toBeGreaterThan(0);
    expect(waiting).toContain(`workBytes=${count * 100}/${MAX_WORK_BYTES}`);
    expect(waiting).toContain(`workConn=${count}/256`);
    expect(waiting).toContain("controlConn=0/16");
    expect(waiting).toContain(`pending=${count}`);
    await Promise.all(scheduled);
    expect(describeGatewayRequestStartPressure("conn-1")).toBe(
      `work=0/1024 workBytes=0/${MAX_WORK_BYTES} workConn=0/256 control=0/1024 controlBytes=0/${MAX_CONTROL_BYTES} controlConn=0/16 pending=0`,
    );
  });
});
