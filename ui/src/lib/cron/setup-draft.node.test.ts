// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  parseSetupDraft,
  SETUP_DRAFT_INSTRUCTION_MAX,
  SETUP_DRAFT_TITLE_MAX,
  setupDraftSearch,
} from "./setup-draft.ts";
import { defaultSetupHearing, startSetupAnswers, type SetupAnswers } from "./setup-patterns.ts";

const NOW = new Date("2027-03-10T12:00:00Z");

describe("setup guide draft links", () => {
  it("carries every answer through a link and back", () => {
    const answers: SetupAnswers = {
      ...startSetupAnswers("report", NOW),
      title: "Weekly report",
      instruction: "Report on last week's tasks.\nGroup them by project & owner: 100% plain text.",
      when: { kind: "weekly", day: 0, time: "18:30" },
      hearing: {
        notify: false,
        conversation: true,
        items: false,
        quiet: true,
        failuresAfter: 3,
        failureCooldownMinutes: 360,
      },
    };
    const search = setupDraftSearch(answers);
    expect(search.startsWith("?setup&pattern=report&")).toBe(true);
    expect(parseSetupDraft(search, NOW)).toEqual(answers);
    for (const when of [
      { kind: "daily", time: "07:00" },
      { kind: "weekdays", time: "08:15" },
      { kind: "hours", every: 6 },
      { kind: "once", date: "2027-06-01", time: "09:30" },
    ] as const) {
      expect(parseSetupDraft(setupDraftSearch({ ...answers, when }), NOW)?.when).toEqual(when);
    }
  });

  it("is no draft without a known pattern", () => {
    expect(parseSetupDraft("?setup", NOW)).toBeNull();
    expect(parseSetupDraft("?setup&pattern=scratch", NOW)).toBeNull();
    expect(parseSetupDraft("?setup&pattern=__proto__", NOW)).toBeNull();
  });

  it("reads a hostile link strictly: bounded text, no control characters, defaults for the rest", () => {
    const params = new URLSearchParams({
      pattern: "watch",
      title: `Status\u0007 page\u202Ewatcher ${"x".repeat(200)}`,
      instruction: `Check the page\u0000 now\u202E\n${"y".repeat(5_000)}`,
      when: "hours~0",
      notify: "yes",
      failures: "99",
      cooldown: "7",
      quiet: "0",
      extra: "ignored",
    });
    const draft = parseSetupDraft(`?setup&${params.toString()}`, NOW);
    expect(draft?.title.length).toBeLessThanOrEqual(SETUP_DRAFT_TITLE_MAX);
    expect(draft?.title).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(draft?.instruction.length).toBe(SETUP_DRAFT_INSTRUCTION_MAX);
    expect(draft?.instruction.startsWith("Check the page  now\ny")).toBe(true);
    expect(draft?.when).toEqual({ kind: "hours", every: 1 });
    expect(draft?.hearing).toEqual({ ...defaultSetupHearing("watch"), quiet: false });
    expect(Object.keys(draft ?? {}).toSorted()).toEqual([
      "hearing",
      "instruction",
      "pattern",
      "title",
      "when",
    ]);
  });
});
