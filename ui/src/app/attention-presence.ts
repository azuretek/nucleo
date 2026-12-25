// Tells the Gateway whether this page is in front and what it shows, so every attention transport
// decides by the shared rules (src/shared/attention-rules.ts) whether an alert notifies this
// device, shows as an in-app banner here, or stays quiet. iOS suspends a backgrounded app's web view
// without closing its socket, so the Gateway cannot tell from the connection
// (src/gateway/attention-presence.ts). The page reports what it shows as the local notifications
// read it (readDocumentAttentionView): whether it is in front, which session its chat view shows,
// and whether that session's latest message is in view (attention-view.ts). It repeats a report
// while it stays in front, reports again whenever any of that changes, and reports hidden on
// visibilitychange, pagehide and freeze. A suspended page repeats nothing, so the Gateway lets its
// last report lapse. A native shell may also say it went to the background, which a web view does
// not always get to say itself: it dispatches `openclaw:shell-visibility` on the window with
// `detail: { visible }`, and may await `detail.reported` until the report is sent.
import { listen } from "../lib/reactive/listener.ts";
import { readShownAttentionSession, subscribeShownAttentionSession } from "./attention-view.ts";
import { attentionPageView, readDocumentAttentionView } from "./local-attention-notifications.ts";

export const ATTENTION_PRESENCE_METHOD = "push.presence.set";
export const SHELL_VISIBILITY_EVENT = "openclaw:shell-visibility";
/** Well inside the Gateway's 25 s freshness window, so a page that stays visible never lapses. */
export const ATTENTION_PRESENCE_HEARTBEAT_MS = 10_000;

/** What a shell's event carries in, and what the page hands back on it. */
export type ShellVisibilityDetail = { visible?: unknown; reported?: Promise<boolean> };

/** One report, as push.presence.set takes it. */
export type AttentionPresenceParams = {
  visible: boolean;
  sessionKey: string | null;
  atLatest: boolean;
};

type PresenceClient = {
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>;
};

/**
 * Reports this page on `client`'s connection until the returned stop is called. `resolveSessionKey`
 * turns the chat view's key into the one the Gateway names the session by.
 */
export function startAttentionPresence(
  client: PresenceClient,
  options: { resolveSessionKey?: (sessionKey: string) => string } = {},
): () => void {
  let stopped = false;
  let shellHidden = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let last = "";
  const resolve = options.resolveSessionKey ?? ((sessionKey: string) => sessionKey);

  const send = async (report: AttentionPresenceParams): Promise<boolean> => {
    try {
      await client.request(ATTENTION_PRESENCE_METHOD, report);
      return true;
    } catch {
      return false;
    }
  };
  const read = (forceHidden = false): AttentionPresenceParams => {
    const view = readDocumentAttentionView(readShownAttentionSession());
    const sessionKey = view.sessionKey ? resolve(view.sessionKey) || view.sessionKey : null;
    return {
      visible: !forceHidden && !shellHidden && attentionPageView(view).inFront,
      sessionKey,
      atLatest: view.atLatest,
    };
  };
  const repeatWhile = (visible: boolean) => {
    clearInterval(heartbeat);
    heartbeat = undefined;
    if (visible && !stopped) {
      heartbeat = setInterval(() => void send(read()), ATTENTION_PRESENCE_HEARTBEAT_MS);
    }
  };
  const report = (next: AttentionPresenceParams): Promise<boolean> => {
    if (stopped) {
      return Promise.resolve(false);
    }
    last = JSON.stringify(next);
    repeatWhile(next.visible);
    return send(next);
  };
  const update = () => report(read());
  /** Reports only what changed, for events that fire without a change, such as focus. */
  const updateIfChanged = () => {
    const next = read();
    if (JSON.stringify(next) !== last) {
      void report(next);
    }
  };
  const onShellVisibility = (event: Event) => {
    const detail = (event as CustomEvent<ShellVisibilityDetail | null>).detail;
    if (!detail || typeof detail.visible !== "boolean") {
      return;
    }
    shellHidden = !detail.visible;
    detail.reported = update();
  };

  const stops = [
    listen(document, "visibilitychange", () => void update()),
    listen(window, "pagehide", () => void report(read(true))),
    listen(document, "freeze", () => void report(read(true))),
    listen(window, "pageshow", () => void update()),
    listen(document, "resume", () => void update()),
    listen(window, "focus", updateIfChanged),
    listen(window, "blur", updateIfChanged),
    listen(window, SHELL_VISIBILITY_EVENT, onShellVisibility),
    subscribeShownAttentionSession(updateIfChanged),
  ];
  void update();
  return () => {
    stopped = true;
    clearInterval(heartbeat);
    heartbeat = undefined;
    for (const stop of stops) {
      stop();
    }
  };
}
