import { expect, it } from "vitest";
import { groupSidebarSessionRows } from "./grouping.ts";

const brief = { jobId: "brief", title: "Morning brief" };
const watch = { jobId: "watch", title: "Invoice watch" };
const rows = [
  { key: "plain", createdAt: 9 },
  { key: "brief-1", automationResult: brief, createdAt: 1 },
  { key: "brief-3", automationResult: brief, createdAt: 3 },
  { key: "watch-2", automationResult: watch, createdAt: 2 },
  { key: "brief-pinned", automationResult: brief, pinned: true, createdAt: 4 },
  { key: "brief-filed", automationResult: brief, category: "Work", createdAt: 5 },
];
const keys = (section: { rows: Array<{ key: string }> } | undefined) =>
  section?.rows.map((row) => row.key);

it("groups result conversations under their automation, newest first, apart from other sessions", () => {
  const sections = groupSidebarSessionRows(rows, { knownGroups: ["Work"] });
  const ids = sections.map((section) => section.id);
  expect(keys(sections.find((section) => section.id === "ungrouped"))).toEqual(["plain"]);
  expect(sections.find((section) => section.id === "automation:brief")).toMatchObject({
    automation: brief,
  });
  expect(keys(sections.find((section) => section.id === "automation:brief"))).toEqual([
    "brief-3",
    "brief-1",
  ]);
  expect(keys(sections.find((section) => section.id === "automation:watch"))).toEqual(["watch-2"]);
  expect(ids.indexOf("ungrouped")).toBeLessThan(ids.indexOf("automation:brief"));
  expect(ids.indexOf("automation:brief")).toBeLessThan(ids.indexOf("automation:watch"));
  expect(keys(sections.find((section) => section.id === "pinned"))).toEqual(["brief-pinned"]);
  expect(keys(sections.find((section) => section.id === "category:Work"))).toEqual(["brief-filed"]);
});

it("keeps them out of the flat list too", () => {
  const sections = groupSidebarSessionRows(rows, { grouping: "none" });
  expect(keys(sections.find((section) => section.id === "ungrouped"))).toEqual([
    "plain",
    "brief-filed",
  ]);
  expect(keys(sections.find((section) => section.id === "automation:brief"))).toEqual([
    "brief-3",
    "brief-1",
  ]);
});
