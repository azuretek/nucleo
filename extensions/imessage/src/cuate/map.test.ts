import { describe, expect, it } from "vitest";
import { parseIMessageNotification } from "../monitor/parse-notification.js";
import { mapCuateEvent, type CuateChat } from "./map.js";

const dm: CuateChat = {
  id: "7",
  name: "Avery Quinn",
  isGroup: false,
  service: "iMessage",
  participants: ["+15555550100"],
};
const group: CuateChat = {
  id: "8",
  name: "Weekend plans",
  isGroup: true,
  service: "iMessage",
  participants: ["jordan@example.com", "+15555550177"],
};

const message = (over: Record<string, unknown> = {}) => ({
  id: "GUID-A",
  chatId: "7",
  fromMe: false,
  sender: "+15555550100",
  senderName: "Avery Quinn",
  text: "hello there",
  sentAt: "2026-12-29T18:00:00.000Z",
  replyTo: null,
  attachments: [],
  payloads: 0,
  reactions: [],
  service: "SMS",
  ...over,
});

describe("mapCuateEvent", () => {
  it("maps message.new in a direct chat to the imsg row the shared path reads", () => {
    const mapped = mapCuateEvent({ event: "message.new", data: { message: message() }, chat: dm });
    expect(mapped?.eventId).toBe("message.new:GUID-A");
    expect(mapped?.raw.message).toMatchObject({
      guid: "GUID-A",
      chat_id: 7,
      sender: "+15555550100",
      sender_name: "Avery Quinn",
      is_from_me: false,
      text: "hello there",
      created_at: "2026-12-29T18:00:00.000Z",
      service: "SMS",
      is_group: false,
      chat_identifier: "+15555550100",
      participants: ["+15555550100"],
    });
    expect(parseIMessageNotification(mapped?.raw)?.service).toBe("SMS");
  });

  it("keeps isFromMe and names the direct chat handle for a sent row, as imsg does", () => {
    const mapped = mapCuateEvent({
      event: "message.new",
      data: { message: message({ fromMe: true, sender: null, senderName: null }) },
      chat: dm,
    });
    expect(mapped?.raw.message).toMatchObject({ is_from_me: true, sender: "+15555550100" });
  });

  it("maps a group row with its chat id, name and members", () => {
    const mapped = mapCuateEvent({
      event: "message.new",
      data: {
        message: message({ chatId: "8", sender: "jordan@example.com", service: "iMessage" }),
      },
      chat: group,
    });
    expect(mapped?.raw.message).toMatchObject({
      chat_id: 8,
      is_group: true,
      chat_name: "Weekend plans",
      sender: "jordan@example.com",
    });
    expect(mapped?.raw.message.chat_identifier).toBeUndefined();
  });

  it("falls back to the chat's service when the row names none", () => {
    const mapped = mapCuateEvent({
      event: "message.new",
      data: { message: message({ service: undefined }) },
      chat: dm,
    });
    expect(mapped?.raw.message.service).toBe("iMessage");
  });

  it("carries the thread originator as the reply target", () => {
    const mapped = mapCuateEvent({
      event: "message.new",
      data: { message: message({ replyTo: "GUID-ROOT" }) },
      chat: dm,
    });
    expect(mapped?.raw.message.thread_originator_guid).toBe("GUID-ROOT");
  });

  it("maps an edit to a distinct event per edited text, marked as edited", () => {
    const first = mapCuateEvent({
      event: "message.edited",
      data: { message: message({ text: "fixed", edited: true }) },
      chat: dm,
    });
    const second = mapCuateEvent({
      event: "message.edited",
      data: { message: message({ text: "fixed again", edited: true }) },
      chat: dm,
    });
    expect(first?.eventId).toMatch(/^message\.edited:GUID-A:/);
    expect(first?.eventId).not.toBe(second?.eventId);
    expect(first?.raw.message).toMatchObject({ guid: "GUID-A", text: "[edited] fixed" });
  });

  it("maps a reaction to a tapback row on its target", () => {
    const mapped = mapCuateEvent({
      event: "reaction",
      data: {
        chatId: "7",
        targetId: "GUID-A",
        type: "love",
        emoji: null,
        add: true,
        fromMe: false,
        sender: "+15555550100",
      },
      chat: dm,
    });
    expect(mapped?.raw.message).toMatchObject({
      is_reaction: true,
      reacted_to_guid: "GUID-A",
      reaction_type: "love",
      is_reaction_add: true,
      sender: "+15555550100",
      chat_id: 7,
    });
    expect(mapped?.eventId).toBe(mapped?.raw.message.guid);
  });

  it("drops a row whose chat the server did not list, rather than guessing it is direct", () => {
    expect(
      mapCuateEvent({ event: "message.new", data: { message: message() }, chat: undefined }),
    ).toBeNull();
  });

  it("drops events that are not messages, edits or reactions, and malformed data", () => {
    expect(
      mapCuateEvent({ event: "chat.read", data: { chatId: "7", unread: 0 }, chat: dm }),
    ).toBeNull();
    expect(
      mapCuateEvent({ event: "message.new", data: { message: { id: 3 } }, chat: dm }),
    ).toBeNull();
    expect(
      mapCuateEvent({
        event: "message.new",
        data: { message: message({ chatId: "x" }) },
        chat: dm,
      }),
    ).toBeNull();
  });
});
