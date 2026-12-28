import { expect, it } from "vitest";
import { normalizeDirectCronDeliveryPayloads } from "./delivery-payload-normalization.js";

const list = "Team standup\n\n- Waiting on the design review\n- Release notes drafted";
const block =
  "```openclaw-items\n" +
  JSON.stringify({
    items: [{ key: "review", line: "- Waiting on the design review", title: "Design review" }],
  }) +
  "\n```";
const reply = list + "\n\n" + block;

it("delivers an agent turn's reply to a chat without its items block", () => {
  expect(
    normalizeDirectCronDeliveryPayloads({ deliveryPayloads: [{ text: reply }], summary: reply }),
  ).toEqual({ kind: "deliver", payload: [{ text: list }] });
});

it("delivers the summary fallback without its items block", () => {
  expect(normalizeDirectCronDeliveryPayloads({ deliveryPayloads: [], outputText: reply })).toEqual({
    kind: "deliver",
    payload: [{ text: list }],
  });
});

it("keeps a reply's media and sends nothing for a reply that is only a block", () => {
  expect(
    normalizeDirectCronDeliveryPayloads({
      deliveryPayloads: [{ text: block, mediaUrls: ["https://example.test/chart.png"] }],
    }),
  ).toEqual({
    kind: "deliver",
    payload: [{ text: "", mediaUrls: ["https://example.test/chart.png"] }],
  });
  expect(normalizeDirectCronDeliveryPayloads({ deliveryPayloads: [{ text: block }] })).toEqual({
    kind: "suppress",
    reason: "empty",
  });
});
