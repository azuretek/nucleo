// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { t } from "../../i18n/index.ts";
import { registerCronEnglish } from "../../i18n/locales/en-cron.ts";
import { GUIDED_SETUP_PATTERNS } from "./setup-patterns.ts";

registerCronEnglish();

const SOURCES = [
  "../../pages/cron/setup-wizard.tsx",
  "./setup-agent-prompt.ts",
  "../../pages/activity/watching-view.tsx",
  "../../components/app-sidebar-automations.tsx",
  "../../pages/cron/view.tsx",
];

/** Every literal cron.setup key a setup source asks for. */
function literalKeys(): string[] {
  const keys = new Set<string>();
  for (const source of SOURCES) {
    const text = readFileSync(new URL(source, import.meta.url), "utf8");
    for (const match of text.matchAll(/t\(\s*"(cron\.setup\.[\w.]+)"/gu)) {
      keys.add(match[1]!);
    }
  }
  return [...keys];
}

/** The keys the guide builds from a pattern, a step or a choice. */
function builtKeys(): string[] {
  const perPattern = [
    "title",
    "description",
    "guidance",
    "example1",
    "example2",
    "example3",
    "titleExample",
  ];
  return [
    ...GUIDED_SETUP_PATTERNS.flatMap((pattern) =>
      perPattern.map((field) => `cron.setup.patterns.${pattern}.${field}`),
    ),
    "cron.setup.patterns.scratch.title",
    "cron.setup.patterns.scratch.description",
    ...["pattern", "describe", "when", "hear", "review"].map((step) => `cron.setup.steps.${step}`),
    ...["daily", "weekdays", "weekly", "hours", "once"].map(
      (kind) => `cron.setup.when.kinds.${kind}`,
    ),
    ...["sun", "mon", "tue", "wed", "thu", "fri", "sat"].map(
      (day) => `cron.setup.when.days.${day}`,
    ),
    ...["default", "off"].map((choice) => `cron.setup.hear.failures_${choice}`),
    ...[0, 60, 360, 1440].map((minutes) => `cron.setup.hear.cooldown_${minutes}`),
    ...["ok", "error", "skipped", "timeout"].map((status) => `cron.setup.try.status.${status}`),
    ...["daily", "weekdays"].map((kind) => `cron.setup.summary.${kind}`),
  ];
}

describe("setup guide copy", () => {
  it("has English copy for every key it uses", () => {
    const keys = [...literalKeys(), ...builtKeys()];
    expect(keys.length).toBeGreaterThan(80);
    const missing = keys.filter((key) => t(key) === key || !t(key).trim());
    expect(missing).toEqual([]);
  });

  it("fills every placeholder it declares", () => {
    expect(
      t("cron.setup.progress", { current: "2", total: "5", step: t("cron.setup.steps.describe") }),
    ).toBe("Step 2 of 5: Say what it should do");
    expect(t("cron.setup.hear.failuresMany", { count: "2" })).toBe("After 2 failed runs in a row");
    expect(t("cron.setup.try.notificationSource", { title: "Morning brief" })).toBe(
      "From Morning brief",
    );
  });

  it("uses no em dash", () => {
    const copy = builtKeys().map((key) => t(key));
    expect(copy.filter((text) => text.includes("\u2014"))).toEqual([]);
  });
});
