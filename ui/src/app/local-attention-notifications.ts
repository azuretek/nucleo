// Shows the Gateway's attention.notify events with the Notification API, for a client that
// holds no push subscription, such as a desktop shell. The Gateway decides who is notified,
// with Web Push's settings, scopes and session visibility; this page decides only whether its
// own window already shows the source.
import { listen } from "../lib/reactive/listener.ts";
import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
import { resolveControlUiPaths } from "./browser.ts";
import { isNativeMobileHost } from "./native-web-chrome.ts";
import { webKitHostWindow } from "./native-webkit-bridge.ts";

/** The connect capability that asks the Gateway for attention.notify events. */
export const LOCAL_NOTIFICATIONS_CAP = "notifications.local";
export const ATTENTION_NOTIFY_EVENT = "attention.notify";

export type AttentionNotifyPayload = {
  category: string;
  title: string;
  body: string;
  tag: string;
  /** Control UI path without a leading slash, naming the exact approval, question or reply. */
  path: string;
  sessionKey?: string;
};

/**
 * The hook a native shell exposes so a click can raise its window: `window.focus()` alone does
 * not bring a background desktop window forward. Optional; a browser has none.
 */
export type OpenClawShellBridge = { focusWindow?: () => void };
type ShellWindow = Window & { openclawShell?: OpenClawShellBridge };

/** True where this page can show notifications itself and no native bridge already does. */
export function supportsLocalAttentionNotifications(): boolean {
  return (
    typeof globalThis.Notification === "function" &&
    !isNativeMobileHost() &&
    !webKitHostWindow()?.webkit?.messageHandlers?.openclawNotifications
  );
}

export function readAttentionNotifyPayload(value: unknown): AttentionNotifyPayload | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const text = (key: string) => (typeof record[key] === "string" ? record[key] : undefined);
  const title = text("title");
  const body = text("body");
  const tag = text("tag");
  const path = text("path");
  if (title === undefined || body === undefined || !tag || path === undefined) {
    return null;
  }
  const sessionKey = text("sessionKey");
  return {
    category: text("category") ?? "",
    title,
    body,
    tag,
    path: path.replace(/^\/+/u, ""),
    ...(sessionKey ? { sessionKey } : {}),
  };
}

/** What the window currently shows, read when the event arrives. */
export type AttentionView = {
  hidden: boolean;
  focused: boolean;
  /** The session on screen, or null when the page shows something else. */
  sessionKey: string | null;
};

/**
 * What this document shows now, read the same way for a local notification and for the visibility
 * this page reports to the Gateway (attention-presence.ts).
 */
export function readDocumentAttentionView(sessionKey: string | null): AttentionView {
  return {
    hidden: document.visibilityState === "hidden",
    focused: document.hasFocus(),
    sessionKey,
  };
}

/** Notify unless the focused, visible window is already showing the notification's session. */
export function shouldShowAttentionNotification(
  payload: AttentionNotifyPayload,
  view: AttentionView,
): boolean {
  if (view.hidden || !view.focused) {
    return true;
  }
  return !(
    payload.sessionKey &&
    view.sessionKey &&
    areUiSessionKeysEquivalent(payload.sessionKey, view.sessionKey)
  );
}

/** The absolute URL a notification opens, under this Control UI's base path. */
export function attentionNotificationUrl(
  path: string,
  location: Location = window.location,
): string {
  const [basePath] = resolveControlUiPaths(location.pathname || "/");
  const base = basePath.replace(/\/+$/u, "");
  return new URL(`${base}/${path}`, location.origin).href;
}

function appIconUrl(location: Location = window.location): string {
  const [, resourceBasePath] = resolveControlUiPaths(location.pathname || "/");
  return new URL(`${resourceBasePath.replace(/\/+$/u, "")}/apple-touch-icon.png`, location.origin)
    .href;
}

/** A browser with a push subscription already shows this alert from its service worker. */
async function hasPushSubscription(): Promise<boolean> {
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    return Boolean(await registration?.pushManager?.getSubscription());
  } catch {
    return false;
  }
}

/** Opens the notification's source: focus, raise the shell window, then navigate. */
export function openAttentionNotification(
  payload: AttentionNotifyPayload,
  navigate: (url: string) => void = (url) => window.location.assign(url),
): void {
  window.focus();
  (window as ShellWindow).openclawShell?.focusWindow?.();
  navigate(attentionNotificationUrl(payload.path));
}

export async function handleAttentionNotifyEvent(
  value: unknown,
  readView: () => AttentionView,
): Promise<Notification | null> {
  const payload = readAttentionNotifyPayload(value);
  if (
    !payload ||
    !supportsLocalAttentionNotifications() ||
    Notification.permission !== "granted" ||
    !shouldShowAttentionNotification(payload, readView()) ||
    (await hasPushSubscription())
  ) {
    return null;
  }
  const notification = new Notification(payload.title, {
    body: payload.body,
    tag: payload.tag,
    icon: appIconUrl(),
  });
  listen(notification, "click", () => {
    notification.close();
    openAttentionNotification(payload);
  });
  return notification;
}
