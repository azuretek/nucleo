import { describe, expect, it } from "vitest";
import { sanitizeChatDisplayText } from "../shared/text/chat-display.js";
import {
  parseAutomationResultItems,
  type AutomationResultItem,
} from "./automation-result-items.js";

const block = (value: unknown) => "```openclaw-items\n" + JSON.stringify(value) + "\n```";
const list = "Attachments from today\n\n- report.pdf\n- notes.txt";

// Bidi overrides and isolates, then zero-width characters: none of them shows on screen.
const INVISIBLE = [
  "\u202A",
  "\u202B",
  "\u202C",
  "\u202D",
  "\u202E",
  "\u2066",
  "\u2067",
  "\u2068",
  "\u2069",
  "\u200B",
  "\u200C",
  "\u200D",
  "\u2060",
  "\uFEFF",
];

function onlyItem(item: unknown): AutomationResultItem {
  const parsed = parseAutomationResultItems(list + "\n" + block({ items: [item] }));
  expect(parsed.dropped).toBe(0);
  expect(parsed.items).toHaveLength(1);
  return parsed.items[0]!;
}

describe("result item display fields with invisible characters", () => {
  it("does not let a right-to-left override disguise a title", () => {
    // Shown with the override honoured, this title reads "Open report_exe.pdf".
    const title = "Open report_\u202Efdp.exe";
    const item = onlyItem({ key: "report", line: "- report.pdf", title });
    expect(item.title).not.toContain("\u202E");
    expect(item.title).toBe("Open report_?fdp.exe");
    expect(item.title).toBe(sanitizeChatDisplayText(title));
  });

  it.each(INVISIBLE.map((char) => ["U+" + char.codePointAt(0)!.toString(16).toUpperCase(), char]))(
    "marks %s in a title, a link label and a fact",
    (_name, char) => {
      const item = onlyItem({
        key: "report",
        line: "- report.pdf",
        title: "Open" + char + " report",
        card: {
          links: [{ label: "Shared" + char + " folder", url: "https://files.example.test/today" }],
          facts: [{ label: "Size" + char, value: "2" + char + " MB" }],
        },
      });
      const fields = [
        item.title,
        item.card.links?.[0]?.label,
        item.card.facts?.[0]?.label,
        item.card.facts?.[0]?.value,
      ];
      expect(fields).toEqual(["Open? report", "Shared? folder", "Size?", "2? MB"]);
    },
  );

  it("leaves ordinary text, accents and right-to-left script as written", () => {
    const item = onlyItem({
      key: "notes",
      line: "- notes.txt",
      title: "Café notes \u05e9\u05dc\u05d5\u05dd",
      card: { facts: [{ label: "Owner", value: "Zoë" }] },
    });
    expect(item.title).toBe("Café notes \u05e9\u05dc\u05d5\u05dd");
    expect(item.card.facts).toEqual([{ label: "Owner", value: "Zoë" }]);
  });
});
