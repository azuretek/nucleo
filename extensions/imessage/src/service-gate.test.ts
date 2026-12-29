import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInboundDecisionParams } from "./monitor/inbound-decision.test-support.js";
import { resolveIMessageInboundDecision } from "./monitor/inbound-processing.js";
import { pollVote } from "./test-support/approval.js";
import { loadFreshIMessageReplyCacheForTest } from "./test-support/runtime.js";

const resolveApproval = vi.hoisted(() => vi.fn());

// mock-isolation: approvals resolve against a synthetic Gateway.
vi.mock("openclaw/plugin-sdk/approval-gateway-runtime", () => ({
  resolveApprovalOverGateway: resolveApproval,
}));

const APPROVER = "+15550100001";
const ONLY_IMESSAGE: OpenClawConfig = {
  channels: { imessage: { allowFrom: [APPROVER], inboundServices: ["iMessage"] } },
};
const SERVICE_CASES = [
  ["iMessage", true],
  ["SMS", false],
  ["RCS", false],
  [undefined, false],
] as const;

beforeEach(async () => {
  await loadFreshIMessageReplyCacheForTest();
  resolveApproval.mockReset().mockResolvedValue({
    applied: true,
    approval: { status: "allowed", decision: "allow-once", reason: "user" },
  });
});

afterEach(async () => {
  const state = await import("openclaw/plugin-sdk/plugin-state-test-runtime");
  state.closeOpenClawStateDatabaseForTest();
  vi.restoreAllMocks();
});

describe("inbound service gate", () => {
  it.each(SERVICE_CASES)(
    "admits a %s message only when its service is listed",
    async (service, admitted) => {
      const decision = await resolveIMessageInboundDecision(
        createInboundDecisionParams({ inboundServices: ["iMessage"], message: { service } }),
      );
      expect(decision).toEqual(
        admitted
          ? expect.objectContaining({ kind: "dispatch" })
          : { kind: "drop", reason: "service not allowed" },
      );
    },
  );

  it("refuses a from-me row on an unlisted service before any other rule", async () => {
    const decision = await resolveIMessageInboundDecision(
      createInboundDecisionParams({
        inboundServices: ["iMessage"],
        message: { service: "SMS", is_from_me: true },
      }),
    );
    expect(decision).toEqual({ kind: "drop", reason: "service not allowed" });
  });

  it("accepts every service when no list is configured", async () => {
    const decision = await resolveIMessageInboundDecision(
      createInboundDecisionParams({ message: { service: "SMS" } }),
    );
    expect(decision.kind).toBe("dispatch");
  });

  it.each(SERVICE_CASES)(
    "resolves a %s tapback approval only when its service is listed",
    async (service, resolves) => {
      const { handleIMessageApprovalReaction, registerIMessageApprovalReactionTarget } =
        await import("./approval-reactions.js");
      await registerIMessageApprovalReactionTarget({
        accountId: "default",
        conversation: { chatId: 7, handle: APPROVER },
        messageId: "pending-approval",
        approvalId: "approval-service-gate",
        approvalKind: "exec",
        allowedDecisions: ["allow-once", "deny"],
      });
      const result = await handleIMessageApprovalReaction({
        cfg: ONLY_IMESSAGE,
        accountId: "default",
        message: {
          id: 42,
          guid: "guid-reaction-1",
          chat_id: 7,
          sender: APPROVER,
          service,
          is_reaction: true,
          reaction_emoji: "👍",
          reacted_to_guid: "pending-approval",
        },
        bodyText: "",
      });
      expect(result.handled).toBe(resolves);
      expect(resolveApproval).toHaveBeenCalledTimes(resolves ? 1 : 0);
    },
  );

  it.each(SERVICE_CASES)(
    "resolves a %s poll vote approval only when its service is listed",
    async (service, resolves) => {
      const { iMessageApprovalPollTargets, maybeResolveIMessageApprovalPollVote } =
        await import("./approval-polls.js");
      const chatGuid = "iMessage;+;service-gate-poll";
      const pollGuid = "service-gate-poll-guid";
      const optionId = "service-gate-allow-once";
      await iMessageApprovalPollTargets.register({
        accountId: "default",
        conversation: { chatGuid },
        pollGuid,
        approvalId: "approval-service-gate-poll",
        approvalKind: "exec",
        optionDecisions: [[optionId, "allow-once"]],
        expiresAtMs: Date.now() + 60_000,
      });
      const handled = await maybeResolveIMessageApprovalPollVote({
        cfg: ONLY_IMESSAGE,
        accountId: "default",
        message: pollVote(
          pollGuid,
          [{ option_id: optionId, participant: APPROVER, event_type: "selected" }],
          { sender: APPROVER, chat_guid: chatGuid, is_group: true, service },
        ),
      });
      expect(handled).toBe(resolves);
      expect(resolveApproval).toHaveBeenCalledTimes(resolves ? 1 : 0);
    },
  );
});
