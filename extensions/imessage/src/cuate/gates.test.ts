import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { createInboundDecisionParams } from "../monitor/inbound-decision.test-support.js";
import { resolveIMessageInboundDecision } from "../monitor/inbound-processing.js";
import { SelfChatCache } from "../monitor/self-chat-cache.js";
import type { IMessagePayload } from "../monitor/types.js";
import { installIMessageStateRuntimeForTest } from "../test-support/runtime.js";
import { mapCuateEvent, type CuateChat } from "./map.js";

const OWNER = "+15550100001";
const GUEST = "+15550100002";
const STRANGER = "+15550100003";

type Row = {
  sender: string;
  text: string;
  service: string;
  fromMe?: boolean;
  destination?: string;
};

function imsgRow(row: Row): IMessagePayload {
  return {
    id: 42,
    guid: "GUID-PARITY",
    chat_id: 7,
    sender: row.sender,
    chat_identifier: row.sender,
    ...(row.destination ? { destination_caller_id: row.destination } : {}),
    is_from_me: row.fromMe === true,
    is_group: false,
    service: row.service,
    text: row.text,
  };
}

function cuateRow(row: Row): IMessagePayload {
  const chat: CuateChat = {
    id: "7",
    name: row.sender,
    isGroup: false,
    service: row.service,
    participants: [row.sender],
  };
  const mapped = mapCuateEvent({
    event: "message.new",
    chat,
    data: {
      message: {
        id: "GUID-PARITY",
        chatId: "7",
        fromMe: row.fromMe === true,
        sender: row.fromMe ? null : row.sender,
        text: row.text,
        sentAt: "2026-12-29T18:00:00.000Z",
        attachments: [],
        payloads: 0,
        reactions: [],
        service: row.service,
        ...(row.destination ? { destination: row.destination } : {}),
      },
    },
  });
  if (!mapped) {
    throw new Error("mapping failed");
  }
  return { ...mapped.raw.message, id: null };
}

async function decideOnBoth(
  row: Row,
  overrides: Parameters<typeof createInboundDecisionParams>[0] = {},
) {
  const decide = (message: IMessagePayload) =>
    resolveIMessageInboundDecision(
      createInboundDecisionParams({ selfChatCache: new SelfChatCache(), ...overrides, message }),
    );
  const imsg = await decide(imsgRow(row));
  const cuate = await decide(cuateRow(row));
  const summary = (d: Awaited<ReturnType<typeof decide>>) =>
    d.kind === "dispatch"
      ? {
          kind: d.kind,
          agentId: d.route.agentId,
          agentBodyText: d.agentBodyText,
          service: d.service,
        }
      : d;
  expect(summary(cuate)).toEqual(summary(imsg));
  return summary(cuate);
}

const bindings: OpenClawConfig["bindings"] = [
  {
    agentId: "guest-ann",
    match: { channel: "imessage", accountId: "default", peer: { kind: "direct", id: GUEST } },
    addressing: { mode: "triggers", triggers: ["^\\s*robo\\b"] },
  },
];
const cfg: OpenClawConfig = { agents: { entries: { main: {}, "guest-ann": {} } }, bindings };

beforeEach(() => {
  installIMessageStateRuntimeForTest();
});

describe("phase 1 gates decide the same on the imsg and Cuate transports", () => {
  it("inboundServices", async () => {
    expect(
      await decideOnBoth(
        { sender: STRANGER, text: "hi", service: "SMS" },
        { inboundServices: ["iMessage"] },
      ),
    ).toEqual({ kind: "drop", reason: "service not allowed" });
    expect(
      await decideOnBoth(
        { sender: STRANGER, text: "hi", service: "iMessage" },
        { inboundServices: ["iMessage"] },
      ),
    ).toMatchObject({ kind: "dispatch", service: "iMessage" });
  });

  it("requireBinding", async () => {
    expect(
      await decideOnBoth(
        { sender: STRANGER, text: "hi", service: "iMessage" },
        { cfg, requireBinding: true },
      ),
    ).toEqual({ kind: "drop", reason: "no binding" });
  });

  it("addressing triggers", async () => {
    expect(
      await decideOnBoth({ sender: GUEST, text: "dinner at 8?", service: "iMessage" }, { cfg }),
    ).toEqual({ kind: "drop", reason: "not addressed" });
    expect(
      await decideOnBoth(
        { sender: GUEST, text: "robo what time is it", service: "iMessage" },
        { cfg },
      ),
    ).toMatchObject({ kind: "dispatch", agentId: "guest-ann", agentBodyText: "what time is it" });
  });

  it("selfChat routes the owner's own thread to its agent when the row names its destination", async () => {
    expect(
      await decideOnBoth(
        {
          sender: OWNER,
          text: "what is on today",
          service: "iMessage",
          fromMe: true,
          destination: OWNER,
        },
        { cfg, selfChat: { agentId: "main" } },
      ),
    ).toMatchObject({ kind: "dispatch", agentId: "main" });
  });

  it("selfChat fails closed the same way when a sent row names no destination", async () => {
    expect(
      await decideOnBoth(
        { sender: OWNER, text: "what is on today", service: "iMessage", fromMe: true },
        { cfg, selfChat: { agentId: "main" } },
      ),
    ).toEqual({ kind: "drop", reason: "from me" });
  });
});
