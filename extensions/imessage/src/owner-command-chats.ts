import { normalizeIMessageHandle, parseIMessageTarget, type IMessageTarget } from "./targets.js";

/** The chat an owner command came from, held while the turn that answers it runs. */
export type IMessageOwnerCommandChat = {
  accountId: string;
  chatId: number;
  chatGuid?: string;
  chatIdentifier?: string;
  /** The other person's handle in a one-to-one chat; a send to it lands in the same chat. */
  peerHandle?: string;
};

const held = new Map<string, IMessageOwnerCommandChat[]>();

function sessionId(sessionKey: string): string {
  return sessionKey.trim().toLowerCase();
}

/**
 * Hold the chat for the turn answering an owner command. The turn's reply reaches that chat
 * only through the owner reply gate, so the session's own sends there are refused until release.
 */
export function holdIMessageOwnerCommandChat(
  sessionKey: string,
  chat: IMessageOwnerCommandChat,
): () => void {
  const key = sessionId(sessionKey);
  held.set(key, [...(held.get(key) ?? []), chat]);
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const rest = (held.get(key) ?? []).filter((entry) => entry !== chat);
    if (rest.length > 0) {
      held.set(key, rest);
    } else {
      held.delete(key);
    }
  };
}

function parseTarget(to: string): IMessageTarget | undefined {
  try {
    return parseIMessageTarget(to);
  } catch {
    return undefined;
  }
}

function targetsChat(target: IMessageTarget, chat: IMessageOwnerCommandChat): boolean {
  switch (target.kind) {
    case "chat_id":
      return target.chatId === chat.chatId;
    case "chat_guid":
      return chat.chatGuid !== undefined && target.chatGuid === chat.chatGuid;
    case "chat_identifier":
      return chat.chatIdentifier !== undefined && target.chatIdentifier === chat.chatIdentifier;
    case "handle":
      return (
        chat.peerHandle !== undefined && normalizeIMessageHandle(target.to) === chat.peerHandle
      );
  }
  return false;
}

/**
 * Refuse a send from a session that is answering an owner command into that same chat, such as
 * the message tool's send, reply or any other action in that chat. Sends from any other session, or to any other chat, pass.
 */
export function assertIMessageSendOutsideOwnerCommandChat(params: {
  sessionKey?: string | null;
  accountId?: string | null;
  /** The send's target as given, or already parsed by a message action. */
  to?: string | IMessageTarget | null;
}): void {
  if (!params.sessionKey || !params.to) {
    return;
  }
  const chats = held.get(sessionId(params.sessionKey));
  if (!chats) {
    return;
  }
  const to = typeof params.to === "string" ? parseTarget(params.to) : params.to;
  if (!to) {
    return;
  }
  const hit = chats.some(
    (chat) => (!params.accountId || params.accountId === chat.accountId) && targetsChat(to, chat),
  );
  if (hit) {
    throw new Error(
      "iMessage: this turn answers an owner command in this chat, and its reply reaches the chat only through the owner reply gate. Answer with a normal reply instead of sending to the chat.",
    );
  }
}
