import { describe, expect, it } from "vitest";
import { findRunReplyMessageId } from "./route-run-anchor.ts";

const message = (role: string, id: string, runId: string) => ({
  role,
  content: "text",
  __openclaw: { id, runId },
});

describe("findRunReplyMessageId", () => {
  it("finds the last saved assistant message the run wrote", () => {
    const messages = [
      message("user", "u1", "run-7"),
      message("assistant", "a1", "run-7"),
      message("assistant", "a2", "run-7"),
      message("assistant", "b1", "run-8"),
    ];
    expect(findRunReplyMessageId(messages, "run-7")).toBe("a2");
    expect(findRunReplyMessageId(messages, "run-9")).toBeNull();
  });
});
