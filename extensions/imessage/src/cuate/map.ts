import { createHash } from "node:crypto";
import {
  isRecord,
  readNonEmptyStringPreservingWhitespace,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { IMessageAttachment, IMessagePayload } from "../monitor/types.js";

export type CuateChat = {
  id: string;
  name: string;
  isGroup: boolean;
  service: string;
  participants: string[];
  /** Each participant's contact name as the Mac's Contacts know it; absent or empty when unnamed. */
  members?: Array<{ handle?: string; name?: string }>;
};

export type CuateIngressRaw = {
  message: IMessagePayload;
  cuate: { eventId: string };
};

export type CuateMappedEvent = { eventId: string; raw: CuateIngressRaw };

const EDITED_PREFIX = "[edited] ";

function chatRowId(chatId: unknown): number | null {
  if (typeof chatId !== "string" || !/^\d{1,15}$/.test(chatId)) {
    return null;
  }
  const id = Number(chatId);
  return Number.isSafeInteger(id) ? id : null;
}

export function cuateEventChatId(event: string, data: unknown): string | null {
  if (!isRecord(data)) {
    return null;
  }
  if (event === "reaction") {
    return readNonEmptyStringPreservingWhitespace(data.chatId) ?? null;
  }
  return isRecord(data.message)
    ? (readNonEmptyStringPreservingWhitespace(data.message.chatId) ?? null)
    : null;
}

// The owner's own contact names for the chat's participants, never set by the participants.
function participantNames(chat: CuateChat): Record<string, string> | undefined {
  const inChat = new Set(chat.participants);
  const names: Record<string, string> = {};
  for (const member of chat.members ?? []) {
    const handle = typeof member?.handle === "string" ? member.handle : "";
    const name = typeof member?.name === "string" ? member.name.trim() : "";
    if (handle && name && inChat.has(handle)) {
      names[handle] = name;
    }
  }
  return Object.keys(names).length ? names : undefined;
}

function chatFields(chat: CuateChat, chatId: number) {
  const directHandle =
    !chat.isGroup && chat.participants.length === 1 ? chat.participants[0] : undefined;
  const names = participantNames(chat);
  return {
    chat_id: chatId,
    is_group: chat.isGroup,
    participants: chat.participants,
    ...(names ? { participant_names: names } : {}),
    ...(chat.isGroup ? { chat_name: chat.name } : {}),
    ...(directHandle ? { chat_identifier: directHandle } : {}),
    directHandle,
  };
}

function attachmentsOf(value: unknown): IMessageAttachment[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isRecord).map((attachment) => ({
    mime_type: readNonEmptyStringPreservingWhitespace(attachment.mime) ?? null,
    transfer_name: readNonEmptyStringPreservingWhitespace(attachment.name) ?? null,
    missing: true,
  }));
}

function mapMessage(event: "message.new" | "message.edited", data: unknown, chat: CuateChat) {
  const message = isRecord(data) && isRecord(data.message) ? data.message : null;
  const guid = readNonEmptyStringPreservingWhitespace(message?.id);
  const chatId = chatRowId(message?.chatId);
  if (
    !message ||
    !guid ||
    chatId === null ||
    String(chatId) !== chat.id ||
    typeof message.text !== "string"
  ) {
    return null;
  }
  const fromMe = message.fromMe === true;
  const { directHandle, ...fields } = chatFields(chat, chatId);
  const text = event === "message.edited" ? EDITED_PREFIX + message.text : message.text;
  const payload: IMessagePayload = {
    guid,
    ...fields,
    sender: fromMe
      ? (directHandle ?? null)
      : (readNonEmptyStringPreservingWhitespace(message.sender) ?? null),
    sender_name: fromMe
      ? null
      : (readNonEmptyStringPreservingWhitespace(message.senderName) ?? null),
    destination_caller_id: readNonEmptyStringPreservingWhitespace(message.destination) ?? null,
    service: readNonEmptyStringPreservingWhitespace(message.service) ?? chat.service,
    is_from_me: fromMe,
    text,
    created_at: readNonEmptyStringPreservingWhitespace(message.sentAt) ?? null,
    thread_originator_guid: readNonEmptyStringPreservingWhitespace(message.replyTo) ?? null,
    attachments: attachmentsOf(message.attachments),
  };
  const eventId =
    event === "message.new"
      ? `message.new:${guid}`
      : `message.edited:${guid}:${createHash("sha256").update(message.text, "utf8").digest("hex").slice(0, 16)}`;
  return { eventId, raw: { message: payload, cuate: { eventId } } };
}

function mapReaction(data: unknown, chat: CuateChat) {
  if (!isRecord(data)) {
    return null;
  }
  const chatId = chatRowId(data.chatId);
  const targetId = readNonEmptyStringPreservingWhitespace(data.targetId);
  const type = readNonEmptyStringPreservingWhitespace(data.type);
  if (chatId === null || String(chatId) !== chat.id || !targetId || !type) {
    return null;
  }
  const fromMe = data.fromMe === true;
  const { directHandle, ...fields } = chatFields(chat, chatId);
  const sender = fromMe
    ? (directHandle ?? null)
    : (readNonEmptyStringPreservingWhitespace(data.sender) ?? null);
  const emoji = readNonEmptyStringPreservingWhitespace(data.emoji);
  const add = data.add !== false;
  const eventId = [
    "reaction",
    targetId,
    fromMe ? "me" : (sender ?? ""),
    type,
    emoji ?? "",
    add ? "add" : "remove",
  ].join(":");
  const payload: IMessagePayload = {
    guid: eventId,
    ...fields,
    sender,
    service: chat.service,
    is_from_me: fromMe,
    text: "",
    is_reaction: true,
    reacted_to_guid: targetId,
    reaction_type: type,
    reaction_emoji: emoji ?? null,
    is_reaction_add: add,
  };
  return { eventId, raw: { message: payload, cuate: { eventId } } };
}

export function mapCuateEvent(params: {
  event: string;
  data: unknown;
  chat: CuateChat | undefined;
}): CuateMappedEvent | null {
  if (!params.chat) {
    return null;
  }
  if (params.event === "message.new" || params.event === "message.edited") {
    return mapMessage(params.event, params.data, params.chat);
  }
  if (params.event === "reaction") {
    return mapReaction(params.data, params.chat);
  }
  return null;
}
