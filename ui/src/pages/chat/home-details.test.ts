// @vitest-environment node
import { expect, it } from "vitest";
import { isHomeConversation } from "./home-details.ts";

it.each([
  ["agent:main:main", "main", true],
  ["agent:main:MAIN", "main", true],
  ["agent:research:home", "home", true],
  ["global", "main", true],
  ["agent:main:taxes", "main", false],
  ["agent:main:subagent:main", "main", false],
] as const)("treats %s with main key %s as Home: %s", (sessionKey, mainKey, home) => {
  expect(isHomeConversation(sessionKey, mainKey)).toBe(home);
});
