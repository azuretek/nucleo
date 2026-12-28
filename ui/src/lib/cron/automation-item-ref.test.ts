import { describe, expect, it } from "vitest";
import { automationItemRefFromHref } from "./automation-item-ref.ts";

const origin = "https://gateway.example.test";
const ref = "x7Kp2QmN9vLr4TsW8yZb3A";

describe("automation item link", () => {
  it.each([
    ["/chat?item=" + ref, "", ref],
    ["/ui/chat?item=" + ref, "/ui", ref],
    [origin + "/chat?draft=hi&item=" + ref, "", ref],
  ])("reads the reference from %s", (href, basePath, expected) => {
    expect(automationItemRefFromHref(href, basePath, origin)).toBe(expected);
  });

  it.each([
    ["another origin", "https://other.example.test/chat?item=" + ref],
    ["another route", "/automations?item=" + ref],
    ["a malformed reference", "/chat?item=../../x"],
    ["no reference", "/chat"],
    ["a script URL", "javascript:alert(1)//?item=" + ref],
  ])("ignores %s", (_case, href) => {
    expect(automationItemRefFromHref(href, "", origin)).toBeUndefined();
  });
});
