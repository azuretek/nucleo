import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { isIMessageApprovalServiceAllowed } from "../approval-auth.js";
import { installIMessageStateRuntimeForTest } from "../test-support/runtime.js";
import { createInboundDecisionParams } from "./inbound-decision.test-support.js";
import { resolveIMessageInboundDecision } from "./inbound-processing.js";
import { SelfChatCache } from "./self-chat-cache.js";

const OWNER_PHONE = "+15550100001";
const OWNER_EMAIL = "owner@example.com";
const GUEST = "+15550100002";
const cfg: OpenClawConfig = {
  agents: { entries: { main: {}, "guest-ann": {} } },
  bindings: [
    {
      agentId: "guest-ann",
      match: { channel: "imessage", accountId: "default", peer: { kind: "direct", id: GUEST } },
    },
  ],
};
const selfChat = { agentId: "main" };

type Message = Parameters<typeof createInboundDecisionParams>[0] extends infer P
  ? P extends { message?: infer M }
    ? M
    : never
  : never;

function ownerRow(overrides: Message = {}): Message {
  const handle = overrides?.sender ?? OWNER_PHONE;
  return {
    sender: handle,
    chat_identifier: handle,
    destination_caller_id: handle,
    is_from_me: true,
    is_group: false,
    service: "iMessage",
    text: "zilla what is on today",
    ...overrides,
  };
}

function decide(
  message: Message,
  overrides: Parameters<typeof createInboundDecisionParams>[0] = {},
) {
  return resolveIMessageInboundDecision(
    createInboundDecisionParams({
      cfg,
      selfChat,
      selfChatCache: new SelfChatCache(),
      ...overrides,
      message,
    }),
  );
}

beforeEach(() => {
  installIMessageStateRuntimeForTest();
});

describe("owner self-chat route", () => {
  it.each([OWNER_PHONE, OWNER_EMAIL])(
    "routes the owner's own iMessage note to %s to the owner agent",
    async (handle) => {
      const decision = await decide(ownerRow({ sender: handle }));
      expect(decision).toMatchObject({ kind: "dispatch", route: { agentId: "main" } });
    },
  );

  it.each(["SMS", "RCS", undefined])("drops a self-chat row sent over %s", async (service) => {
    expect(await decide(ownerRow({ service }))).toEqual({
      kind: "drop",
      reason: "service not allowed",
    });
  });

  it("drops the received copy of a self-chat note even without its sent twin", async () => {
    expect(await decide(ownerRow({ is_from_me: false }))).toEqual({
      kind: "drop",
      reason: "self-chat reflection",
    });
  });

  it("drops an SMS that spoofs the owner's number in the owner's own thread", async () => {
    expect(await decide(ownerRow({ is_from_me: false, service: "SMS" }))).toEqual({
      kind: "drop",
      reason: "service not allowed",
    });
  });

  it("follows the owner route's own service list", async () => {
    const decision = await decide(ownerRow({ service: "SMS" }), {
      selfChat: { agentId: "main", inboundServices: ["iMessage", "SMS"] },
      inboundServices: ["iMessage"],
    });
    expect(decision).toMatchObject({ kind: "dispatch", route: { agentId: "main" } });
  });

  it("keeps a guest on the guest's own agent", async () => {
    const decision = await decide({
      sender: GUEST,
      chat_identifier: GUEST,
      destination_caller_id: OWNER_PHONE,
      service: "iMessage",
      text: "hello",
    });
    expect(decision).toMatchObject({ kind: "dispatch", route: { agentId: "guest-ann" } });
  });

  it("never lets anyone but the owner's self-chat reach the owner agent", async () => {
    const stranger = "+15550100009";
    const decision = await decide(
      {
        sender: stranger,
        chat_identifier: stranger,
        destination_caller_id: OWNER_PHONE,
        service: "iMessage",
        text: "hello",
      },
      {
        cfg: {
          ...cfg,
          bindings: [
            ...(cfg.bindings ?? []),
            {
              agentId: "main",
              match: {
                channel: "imessage",
                accountId: "default",
                peer: { kind: "direct", id: stranger },
              },
            },
          ],
        },
      },
    );
    expect(decision).toEqual({ kind: "drop", reason: "owner agent reserved for self-chat" });
  });

  it("still drops the owner's messages in other people's chats", async () => {
    const decision = await decide({
      sender: OWNER_PHONE,
      chat_identifier: GUEST,
      destination_caller_id: OWNER_PHONE,
      is_from_me: true,
      service: "iMessage",
      text: "zilla are you there",
    });
    expect(decision).toEqual({ kind: "drop", reason: "from me" });
  });
});

describe("owner self-chat approvals", () => {
  it.each([
    ["iMessage", true],
    ["SMS", false],
    [undefined, false],
  ] as const)("accepts a %s approval only over the owner route's services", (service, allowed) => {
    const ownerOnly: OpenClawConfig = { channels: { imessage: { selfChat: { agentId: "main" } } } };
    expect(
      isIMessageApprovalServiceAllowed({ cfg: ownerOnly, accountId: "default", service }),
    ).toBe(allowed);
  });
});
