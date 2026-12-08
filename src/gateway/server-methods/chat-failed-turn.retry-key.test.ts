import { describe, expect, it } from "vitest";
import { failedTurnRetryKey } from "./chat-failed-turn.js";

describe("failed turn retry key construction", () => {
  it("gives every retry of one run the same key", () => {
    // This checks the key value only. At-most-once execution is enforced by the
    // gateway dedupe at chat.send, not by this construction test.
    expect(failedTurnRetryKey("run-1")).toBe("run-1:retry");
    expect(failedTurnRetryKey("run-1")).toBe(failedTurnRetryKey("run-1"));
  });

  it("keeps separate runs separate", () => {
    expect(failedTurnRetryKey("run-1")).not.toBe(failedTurnRetryKey("run-2"));
  });
});
