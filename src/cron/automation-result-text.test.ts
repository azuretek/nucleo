import { describe, expect, it } from "vitest";
import { automationResultNotificationLines, stripResultLinks } from "./automation-result-text.js";

describe("stripResultLinks", () => {
  it("keeps a Markdown link's label and replaces every address with a marker", () => {
    expect(
      stripResultLinks(
        "See ![chart](https://x.invalid/c.png), [docs](http://x.invalid), mailto:a@x.invalid, tel:+15550100, ftp://x.invalid/f and javascript:alert",
      ),
    ).toBe("See chart, docs, [link], [link], [link] and [link]");
    expect(stripResultLinks("[](https://x.invalid)")).toBe("[link]");
    expect(stripResultLinks("No links here.")).toBe("No links here.");
  });
});

describe("automationResultNotificationLines", () => {
  it("skips a command's output headings and keeps an agent's lines as written", () => {
    expect(automationResultNotificationLines("stdout:\nprice 12\nstderr:", true)).toEqual([
      "price 12",
    ]);
    expect(automationResultNotificationLines("stdout:\nprice 12", false)).toEqual([
      "stdout:",
      "price 12",
    ]);
  });
});
