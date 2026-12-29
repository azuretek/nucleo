import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { installIMessageStateRuntimeForTest } from "../test-support/runtime.js";
import { createInboundDecisionParams } from "./inbound-decision.test-support.js";
import { resolveIMessageInboundDecision } from "./inbound-processing.js";

const GUEST = "+15550100002";
const cfg: OpenClawConfig = {
  agents: { ownership: "explicit", entries: { main: {}, "guest-ann": {} } },
  bindings: [
    {
      agentId: "guest-ann",
      match: { channel: "imessage", peer: { kind: "direct", id: GUEST } },
      addressing: { mode: "triggers", triggers: ["^\\s*robo\\b"] },
    },
  ],
};

function guestText(text: string) {
  return resolveIMessageInboundDecision(
    createInboundDecisionParams({
      cfg,
      message: { sender: GUEST, chat_identifier: GUEST, service: "iMessage", text },
    }),
  );
}

beforeEach(() => {
  installIMessageStateRuntimeForTest();
});

describe("route addressing on iMessage", () => {
  it("leaves a personal text that does not address the agent alone", async () => {
    expect(await guestText("are we still on for dinner?")).toEqual({
      kind: "drop",
      reason: "not addressed",
    });
  });

  it("answers a text that starts with the trigger and hands the agent the rest", async () => {
    expect(await guestText("robo what time is it in Lisbon")).toMatchObject({
      kind: "dispatch",
      route: { agentId: "guest-ann" },
      agentBodyText: "what time is it in Lisbon",
    });
  });
});
