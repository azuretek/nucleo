// Tells the Gateway whether this page is seen, so a phone app in the background still gets its
// attention alerts through native push. iOS suspends a backgrounded app's web view without closing
// its socket, so the Gateway cannot tell from the connection (src/gateway/attention-presence.ts).
// The page reports its document's visibility as the local notifications read it
// (readDocumentAttentionView), repeats a visible report while it stays visible, and reports hidden
// on visibilitychange, pagehide and freeze. A suspended page repeats nothing, so the Gateway lets
// its last visible report lapse. A native shell may also say it went to the background, which a
// web view does not always get to say itself: it dispatches `openclaw:shell-visibility` on the
// window with `detail: { visible }`, and may await `detail.reported` until the report is sent.
import { listen } from "../lib/reactive/listener.ts";
import { readDocumentAttentionView } from "./local-attention-notifications.ts";

export const ATTENTION_PRESENCE_METHOD = "push.presence.set";
export const SHELL_VISIBILITY_EVENT = "openclaw:shell-visibility";
/** Well inside the Gateway's 25 s freshness window, so a page that stays visible never lapses. */
export const ATTENTION_PRESENCE_HEARTBEAT_MS = 10_000;

/** What a shell's event carries in, and what the page hands back on it. */
export type ShellVisibilityDetail = { visible?: unknown; reported?: Promise<boolean> };

type PresenceClient = {
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>;
};

/** Reports this page's visibility on `client`'s connection until the returned stop is called. */
export function startAttentionPresence(client: PresenceClient): () => void {
  let stopped = false;
  let shellHidden = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const send = async (visible: boolean): Promise<boolean> => {
    try {
      await client.request(ATTENTION_PRESENCE_METHOD, { visible });
      return true;
    } catch {
      return false;
    }
  };
  const repeatWhile = (visible: boolean) => {
    clearInterval(heartbeat);
    heartbeat = undefined;
    if (visible && !stopped) {
      heartbeat = setInterval(() => void send(true), ATTENTION_PRESENCE_HEARTBEAT_MS);
    }
  };
  const report = (visible: boolean): Promise<boolean> => {
    if (stopped) {
      return Promise.resolve(false);
    }
    repeatWhile(visible);
    return send(visible);
  };
  const update = () => report(!shellHidden && !readDocumentAttentionView(null).hidden);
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
    listen(window, "pagehide", () => void report(false)),
    listen(document, "freeze", () => void report(false)),
    listen(window, "pageshow", () => void update()),
    listen(document, "resume", () => void update()),
    listen(window, SHELL_VISIBILITY_EVENT, onShellVisibility),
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
