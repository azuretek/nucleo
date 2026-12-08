import { describe, expect, it } from "vitest";
import { failedTurnRetryKey } from "./chat-failed-turn.js";

describe("failed turn retry key", () => {
  it("gives every retry of one run the same at-most-once key", () => {
    // Two devices, or a double click, submit the same key and run the turn once.
    expect(failedTurnRetryKey("run-1")).toBe("run-1:retry");
    expect(failedTurnRetryKey("run-1")).toBe(failedTurnRetryKey("run-1"));
  });

  it("keeps separate runs separate", () => {
    expect(failedTurnRetryKey("run-1")).not.toBe(failedTurnRetryKey("run-2"));
  });
});
