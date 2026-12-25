// Which session this page shows, and whether that session's latest message is in view. The
// Gateway decides from this report whether an alert notifies, shows as an in-app banner or stays
// quiet (src/shared/attention-rules.ts), and this page decides the same way for the alerts it is
// handed. The chat page names the session on screen whenever its layout syncs (the active pane, or
// the first visible one), and each chat pane registers how to read whether it is at its latest
// message, which is read only when a report or an alert needs it. The Gateway treats a session on
// screen the same whether it is at its latest message or not, so a scroll needs no report of its
// own; this page reads it fresh for each alert.
import { createChangeListeners } from "../../../src/shared/listeners.js";
import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";

export type ShownAttentionSession = { sessionKey: string; atLatest: boolean };

let shownSessionKey: string | null = null;
const latestReaders = new Map<string, () => boolean>();
const listeners = createChangeListeners();

/** Names the session the chat page shows; null when it shows none or is gone. */
export function showAttentionSession(sessionKey: string | null): void {
  const next = sessionKey?.trim() || null;
  if (next === shownSessionKey) {
    return;
  }
  shownSessionKey = next;
  listeners.publish();
}

/** Registers how a chat pane showing `sessionKey` reads whether its latest message is in view. */
export function registerAttentionLatestReader(sessionKey: string, read: () => boolean): void {
  latestReaders.set(sessionKey, read);
}

function readAtLatest(sessionKey: string): boolean {
  const exact = latestReaders.get(sessionKey);
  if (exact) {
    return exact();
  }
  for (const [key, read] of latestReaders) {
    if (areUiSessionKeysEquivalent(key, sessionKey)) {
      return read();
    }
  }
  return true;
}

/** The session this page shows, or null when it shows none. */
export function readShownAttentionSession(): ShownAttentionSession | null {
  return shownSessionKey
    ? { sessionKey: shownSessionKey, atLatest: readAtLatest(shownSessionKey) }
    : null;
}

/** Calls `listener` whenever the shown session changes. */
export function subscribeShownAttentionSession(listener: () => void): () => void {
  return listeners.subscribe(listener);
}

/** Test seam: forget the shown session and every pane's reader. */
export function resetShownAttentionSessionForTest(): void {
  shownSessionKey = null;
  latestReaders.clear();
  listeners.publish();
}
