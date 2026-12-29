import { createHash } from "node:crypto";
import { wrapExternalContent } from "../security/external-content.js";

/** A wake-armed background command the last Gateway lost, as its restart notice names it. */
export type LostBackgroundCommand = {
  /** The process session id the exec call returned. */
  id: string;
  /** The call's own title, or only the program name; never its arguments. */
  title?: string;
  startedAt: number;
};

type Chat = { agentId: string; sessionKey: string };

const chatKey = (chat: Chat) => JSON.stringify([chat.agentId, chat.sessionKey]);

// A worker whose command the restart lost gets no exit notice of its own: its restart resume
// carries the news instead. These wait here, for one Gateway lifetime, until that resume does.
const awaitingRestartResume = new Map<string, LostBackgroundCommand[]>();

/** Startup records each lost command whose session learns of it from its restart resume. */
export function recordLostCommandForRestartResume(chat: Chat, command: LostBackgroundCommand) {
  const key = chatKey(chat);
  const commands = awaitingRestartResume.get(key) ?? [];
  if (!commands.some((known) => known.id === command.id)) {
    commands.push(command);
  }
  awaitingRestartResume.set(key, commands);
}

export function listLostCommandsForRestartResume(chat: Chat): readonly LostBackgroundCommand[] {
  return [...(awaitingRestartResume.get(chatKey(chat)) ?? [])];
}

/** An accepted resume told the session; a later one must not tell it again. */
export function settleLostCommandsForRestartResume(
  chat: Chat,
  told: readonly LostBackgroundCommand[],
) {
  const key = chatKey(chat);
  const ids = new Set(told.map((command) => command.id));
  const remaining = (awaitingRestartResume.get(key) ?? []).filter(
    (command) => !ids.has(command.id),
  );
  if (remaining.length) {
    awaitingRestartResume.set(key, remaining);
  } else {
    awaitingRestartResume.delete(key);
  }
}

/** Each Gateway lifetime starts from its own durable rows. */
export function clearLostCommandsForRestartResume() {
  awaitingRestartResume.clear();
}

/**
 * Frame the lost commands as data. A title is model-written and an id is opaque, but a title
 * can quote outside text, so neither may read as an instruction or as the system.
 */
export function formatLostBackgroundCommands(commands: readonly LostBackgroundCommand[]): string {
  const body = commands
    .map(
      (command) =>
        `session ${command.id}, started ${new Date(command.startedAt).toISOString()}: ${
          command.title?.trim() || "untitled background command"
        }`,
    )
    .join("\n");
  // Stable per set of commands, so a replayed notice keeps the same prompt bytes.
  const markerId = createHash("sha256")
    .update(commands.map((command) => command.id).join("\n"))
    .digest("hex")
    .slice(0, 16);
  return wrapExternalContent(body, {
    source: "unknown",
    subject: "Background commands the Gateway restart lost",
    markerId,
  });
}
