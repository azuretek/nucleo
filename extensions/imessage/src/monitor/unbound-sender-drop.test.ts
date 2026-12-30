import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { installIMessageStateRuntimeForTest } from "../test-support/runtime.js";
import { createInboundDecisionParams } from "./inbound-decision.test-support.js";
import { resolveIMessageInboundDecision } from "./inbound-processing.js";

const GUEST = "+15550100002";
const UNBOUND = "+15550100003";
const guestBinding = {
  agentId: "guest-ann",
  match: {
    channel: "imessage",
    accountId: "default",
    peer: { kind: "direct" as const, id: GUEST },
  },
};
const explicitOwnership: OpenClawConfig = {
  agents: { ownership: "explicit", entries: { main: {}, "guest-ann": {} } },
  bindings: [guestBinding],
};

function dm(sender: string) {
  return { sender, chat_identifier: sender, service: "iMessage", text: "hi there" };
}

beforeEach(() => {
  installIMessageStateRuntimeForTest();
});

describe("drop if unbound", () => {
  it("drops an admitted sender with no binding instead of using the default agent", async () => {
    const decision = await resolveIMessageInboundDecision(
      createInboundDecisionParams({
        cfg: { agents: { entries: { main: {} } } },
        requireBinding: true,
        message: dm(UNBOUND),
      }),
    );
    expect(decision).toEqual({ kind: "drop", reason: "no binding" });
  });

  it("drops an unbound sender under explicit agent ownership without a routing error", async () => {
    const decision = await resolveIMessageInboundDecision(
      createInboundDecisionParams({
        cfg: explicitOwnership,
        requireBinding: true,
        message: dm(UNBOUND),
      }),
    );
    expect(decision).toEqual({ kind: "drop", reason: "no binding" });
  });

  it("routes a bound sender to its own agent", async () => {
    const decision = await resolveIMessageInboundDecision(
      createInboundDecisionParams({
        cfg: explicitOwnership,
        requireBinding: true,
        message: dm(GUEST),
      }),
    );
    expect(decision).toMatchObject({ kind: "dispatch", route: { agentId: "guest-ann" } });
  });

  it("refuses a sender outside the allowlist before resolving any route", async () => {
    const decision = await resolveIMessageInboundDecision(
      createInboundDecisionParams({
        cfg: explicitOwnership,
        requireBinding: true,
        dmPolicy: "allowlist",
        allowFrom: [GUEST],
        message: dm(UNBOUND),
      }),
    );
    expect(decision).toEqual({ kind: "drop", reason: "dmPolicy blocked" });
  });

  it("keeps the default agent for unbound senders when no binding is required", async () => {
    const decision = await resolveIMessageInboundDecision(
      createInboundDecisionParams({
        cfg: { agents: { entries: { main: {} } } },
        message: dm(UNBOUND),
      }),
    );
    expect(decision).toMatchObject({
      kind: "dispatch",
      route: { agentId: "main", matchedBy: "default" },
    });
  });
});
