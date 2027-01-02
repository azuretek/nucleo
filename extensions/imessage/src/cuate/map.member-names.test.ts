import { describe, expect, it } from "vitest";
import { mapCuateEvent, type CuateChat } from "./map.js";

const group: CuateChat = {
  id: "8",
  name: "Weekend plans",
  isGroup: true,
  service: "iMessage",
  participants: ["jordan@example.com", "+15555550177", "+15555550188"],
  members: [
    { handle: "jordan@example.com", name: "Jordan Lee" },
    { handle: "+15555550177", name: "" },
    { handle: "+15555550188" },
  ],
};

const message = {
  id: "GUID-G",
  chatId: "8",
  fromMe: true,
  sender: null,
  text: "zilla what time is it",
  sentAt: "2026-12-29T18:00:00.000Z",
  attachments: [],
  payloads: 0,
  reactions: [],
  service: "iMessage",
};

describe("Cuate members' contact names", () => {
  it("carries the names Cuate knows, keyed by handle, and no entry for an unnamed member", () => {
    const mapped = mapCuateEvent({ event: "message.new", data: { message }, chat: group });
    expect(mapped?.raw.message.participant_names).toEqual({ "jordan@example.com": "Jordan Lee" });
  });

  it("adds no field when Cuate sends no members or no names", () => {
    const { members: _members, ...bare } = group;
    const mapped = mapCuateEvent({ event: "message.new", data: { message }, chat: bare });
    expect(mapped?.raw.message).not.toHaveProperty("participant_names");
    const unnamed = mapCuateEvent({
      event: "message.new",
      data: { message },
      chat: { ...group, members: [{ handle: "+15555550188" }] },
    });
    expect(unnamed?.raw.message).not.toHaveProperty("participant_names");
  });

  it("ignores members that are not in the chat's participants", () => {
    const mapped = mapCuateEvent({
      event: "message.new",
      data: { message },
      chat: { ...group, members: [{ handle: "+15555550999", name: "Someone Else" }] },
    });
    expect(mapped?.raw.message).not.toHaveProperty("participant_names");
  });
});
