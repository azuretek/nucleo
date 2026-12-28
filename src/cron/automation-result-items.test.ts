import { describe, expect, it } from "vitest";
import {
  AUTOMATION_RESULT_ITEM_LIMITS,
  parseAutomationResultItems,
} from "./automation-result-items.js";
import { automationResultText } from "./automation-result-text.js";

const block = (value: unknown) =>
  "```openclaw-items\n" + (typeof value === "string" ? value : JSON.stringify(value)) + "\n```";

const milk = {
  key: "milk",
  line: "- Oat milk (2 cartons)",
  title: "Buy oat milk",
  card: {
    text: "The usual brand is out at the corner store.",
    links: [{ label: "Store page", url: "https://shop.example.test/oat-milk" }],
    facts: [{ label: "Quantity", value: "2 cartons" }],
  },
};
const bread = { key: "bread", line: "- Bread", title: "Buy bread" };
const list = "Shopping list for Saturday\n\n- Oat milk (2 cartons)\n- Bread\n- Apples";

describe("automation result items", () => {
  it("leaves a result without items exactly as it was", () => {
    const text = "Three meetings today.\n\n```js\nconsole.log(1)\n```";
    expect(parseAutomationResultItems(text)).toEqual({ text, items: [], dropped: 0 });
  });

  it.each([
    ["a command's stdout", "stdout:\n" + list + "\n\n" + block({ items: [milk, bread] }) + "\n"],
    ["a script's result", list + "\n" + block({ items: [milk, bread] })],
    ["an agent turn's final reply", block({ items: [milk, bread] }) + "\n\n" + list],
  ])("reads the items in %s and removes the block from the visible text", (_kind, text) => {
    const parsed = parseAutomationResultItems(text);
    expect(parsed.text).not.toContain("openclaw-items");
    expect(parsed.text).not.toContain("{");
    expect(parsed.text).toContain("- Oat milk (2 cartons)");
    expect(parsed.items.map((item) => item.key)).toEqual(["milk", "bread"]);
    expect(parsed.items[0]).toEqual(milk);
    expect(parsed.items[1]).toEqual({ ...bread, card: {} });
    expect(parsed.dropped).toBe(0);
  });

  it("strips the block from the result text a notification and a conversation use", () => {
    expect(
      automationResultText({
        action: "finished",
        status: "ok",
        summary: list + "\n" + block({ items: [milk] }),
      }),
    ).toBe(list);
  });

  it("drops each invalid item and keeps the valid ones", () => {
    const parsed = parseAutomationResultItems(
      list +
        "\n" +
        block({
          items: [
            milk,
            { ...bread, key: "has space" },
            { ...bread, line: "- Not in the list" },
            { ...bread, title: "" },
            { ...bread, card: { links: [{ label: "Bad", url: "javascript:alert(1)" }] } },
            { ...bread, card: { links: [{ label: "Plain", url: "http://shop.example.test" }] } },
            { ...milk, key: "milk-again", line: "- Apples" },
            { ...milk, line: "- Bread" },
            { key: "apples", line: "- Apples", title: "Buy apples" },
            "not an object",
          ],
        }),
    );
    expect(parsed.items.map((item) => item.key)).toEqual(["milk", "milk-again"]);
    expect(parsed.dropped).toBe(8);
  });

  it.each([
    ["invalid JSON", "{ not json", "invalid-json"],
    ["a bare array", [milk], "not-an-items-object"],
    ["an unclosed block", "unclosed", "unclosed"],
  ])("removes %s from the visible text and keeps the result", (_case, body, reason) => {
    const text =
      body === "unclosed"
        ? list + "\n```openclaw-items\n" + JSON.stringify({ items: [milk] })
        : list + "\n" + block(body);
    const parsed = parseAutomationResultItems(text);
    expect(parsed).toEqual({ text: list, items: [], dropped: 0, blockError: reason });
  });

  it("keeps at most the item limit and drops the rest", () => {
    const lines = Array.from({ length: 60 }, (_, index) => "- Item " + index);
    const items = lines.map((line, index) => ({ key: "item-" + index, line, title: line }));
    const parsed = parseAutomationResultItems(lines.join("\n") + "\n" + block({ items }));
    expect(parsed.items).toHaveLength(AUTOMATION_RESULT_ITEM_LIMITS.items);
    expect(parsed.dropped).toBe(10);
  });

  it("drops a card over its size limits", () => {
    const tooLong = "x".repeat(AUTOMATION_RESULT_ITEM_LIMITS.cardText + 1);
    const tooManyLinks = Array.from({ length: AUTOMATION_RESULT_ITEM_LIMITS.links + 1 }, () => ({
      label: "Link",
      url: "https://shop.example.test",
    }));
    const parsed = parseAutomationResultItems(
      list +
        "\n" +
        block({
          items: [
            { ...milk, card: { text: tooLong } },
            { ...bread, card: { links: tooManyLinks } },
            {
              key: "apples",
              line: "- Apples",
              title: "A".repeat(AUTOMATION_RESULT_ITEM_LIMITS.title + 1),
            },
          ],
        }),
    );
    expect(parsed.items).toEqual([]);
    expect(parsed.dropped).toBe(3);
  });

  it("ignores a block over the size limit but still removes it", () => {
    const filler = "y".repeat(AUTOMATION_RESULT_ITEM_LIMITS.blockBytes);
    const parsed = parseAutomationResultItems(list + "\n" + block({ items: [milk], filler }));
    expect(parsed).toEqual({ text: list, items: [], dropped: 0, blockError: "too-large" });
  });
});
