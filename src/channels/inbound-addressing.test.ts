import { describe, expect, it } from "vitest";
import { resolveInboundAddressing } from "./inbound-addressing.js";

const agentName = [/\brobo\b/i];

describe("resolveInboundAddressing", () => {
  it("addresses every message without a policy or with mode always", () => {
    expect(
      resolveInboundAddressing({ body: "hi", wasMentioned: false, mentionRegexes: [] }),
    ).toEqual({
      addressed: true,
      body: "hi",
    });
    expect(
      resolveInboundAddressing({
        policy: { mode: "always" },
        body: "hi",
        wasMentioned: false,
        mentionRegexes: [],
      }),
    ).toEqual({ addressed: true, body: "hi" });
  });

  it.each([
    ["robo what is on today", true, "what is on today"],
    ["  Robo, remind me", true, "remind me"],
    ["are you there robo", false, "are you there robo"],
    ["see you at the robotics club", false, "see you at the robotics club"],
  ])("matches the trigger at the start of %j", (body, addressed, expected) => {
    expect(
      resolveInboundAddressing({
        policy: { mode: "triggers", triggers: ["^\\s*robo\\b"] },
        body,
        wasMentioned: false,
        mentionRegexes: [],
      }),
    ).toEqual({ addressed, body: expected });
  });

  it("falls back to the agent's mention patterns when no triggers are listed", () => {
    expect(
      resolveInboundAddressing({
        policy: { mode: "triggers" },
        body: "robo hello",
        wasMentioned: false,
        mentionRegexes: agentName,
      }),
    ).toEqual({ addressed: true, body: "hello" });
  });

  it("keeps the trigger word when asked to", () => {
    expect(
      resolveInboundAddressing({
        policy: { mode: "triggers", triggers: ["^robo\\b"], stripTrigger: false },
        body: "robo hello",
        wasMentioned: false,
        mentionRegexes: [],
      }),
    ).toEqual({ addressed: true, body: "robo hello" });
  });

  it("never sends an empty body for a bare trigger", () => {
    expect(
      resolveInboundAddressing({
        policy: { mode: "triggers", triggers: ["^robo\\b"] },
        body: "robo",
        wasMentioned: false,
        mentionRegexes: [],
      }),
    ).toEqual({ addressed: true, body: "robo" });
  });

  it.each([
    [true, "hello", true],
    [false, "hey robo", true],
    [false, "hello", false],
  ])("mention mode: native=%s body=%j addressed=%s", (wasMentioned, body, addressed) => {
    expect(
      resolveInboundAddressing({
        policy: { mode: "mention" },
        body,
        wasMentioned,
        mentionRegexes: agentName,
      }),
    ).toEqual({ addressed, body });
  });
});
