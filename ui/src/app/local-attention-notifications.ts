// Shows the Gateway's attention.notify events. The Gateway decides who is notified, with Web Push's
// settings, scopes and session visibility; this page decides how, by the shared attention rules
// (src/shared/attention-rules.ts), from what it shows right now: nothing while it shows the alert's
// session (the chat's "new reply" pill covers a reader scrolled up), an in-app banner while it is in
// front on anything else, and a system notification with the Notification API while it is not in
// front, for a client that holds no push subscription, such as a desktop shell. A notification
// replaces the earlier one in its session's thread, and viewing a session closes its thread's
// notifications, the service worker's Web Push ones included.
import {
  decideAttention,
  type AttentionOutcome,
  type AttentionPageView,
} from "../../../src/shared/attention-rules.js";
import { listen } from "../lib/reactive/listener.ts";
import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
import { readShownAttentionSession, type ShownAttentionSession } from "./attention-view.ts";
import { resolveControlUiPaths } from "./browser.ts";
import { isNativeMobileHost } from "./native-web-chrome.ts";
import { webKitHostWindow } from "./native-webkit-bridge.ts";

/** The connect capability that asks the Gateway for attention.notify events. */
export const LOCAL_NOTIFICATIONS_CAP = "notifications.local";
export const ATTENTION_NOTIFY_EVENT = "attention.notify";
export const ATTENTION_WITHDRAW_EVENT = "attention.withdraw";

export type AttentionNotifyPayload = {
  category: string;
  title: string;
  body: string;
  tag: string;
  /** Control UI path without a leading slash, naming the exact approval, question or reply. */
  path: string;
  sessionKey?: string;
  /** The session's thread: a later alert in it replaces this one, and viewing it clears it. */
  thread?: string;
  /** `time-sensitive` for approvals and questions, which block work. */
  interruption?: "time-sensitive" | "active";
  at?: number;
};

export type AttentionWithdrawal = { thread: string; tags: string[]; at: number };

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
  const thread = text("thread");
  const interruption = text("interruption");
  const at = record.at;
  return {
    category: text("category") ?? "",
    title,
    body,
    tag,
    path: path.replace(/^\/+/u, ""),
    ...(sessionKey ? { sessionKey } : {}),
    ...(thread ? { thread } : {}),
    ...(interruption === "time-sensitive" || interruption === "active" ? { interruption } : {}),
    ...(typeof at === "number" && Number.isSafeInteger(at) ? { at } : {}),
  };
}

/** What the window currently shows, read when the event arrives. */
export type AttentionView = {
  hidden: boolean;
  focused: boolean;
  /** The session on screen, or null when the page shows something else. */
  sessionKey: string | null;
  /** Whether that session's latest message is in view. */
  atLatest: boolean;
};

/**
 * What this document shows now, read the same way for a local notification and for the report
 * this page sends the Gateway (attention-presence.ts): its visibility and focus, and the session
 * its chat view shows (attention-view.ts).
 */
export function readDocumentAttentionView(
  shown: ShownAttentionSession | null = readShownAttentionSession(),
): AttentionView {
  return {
    hidden: document.visibilityState === "hidden",
    focused: document.hasFocus(),
    sessionKey: shown?.sessionKey ?? null,
    atLatest: shown?.atLatest ?? true,
  };
}

/**
 * The view as the shared rules read it. A phone app's page is in front whenever it is visible,
 * since its web view does not reliably report focus; a window elsewhere must also be focused.
 */
export function attentionPageView(view: AttentionView): AttentionPageView {
  return {
    inFront: !view.hidden && (view.focused || isNativeMobileHost()),
    sessionKey: view.sessionKey,
    atLatest: view.atLatest,
  };
}

/** How this page shows the alert, by the shared rules. */
export function attentionOutcomeFor(
  payload: Pick<AttentionNotifyPayload, "sessionKey">,
  view: AttentionView,
): AttentionOutcome {
  return decideAttention(
    attentionPageView(view),
    payload.sessionKey ? { sessionKey: payload.sessionKey } : {},
    areUiSessionKeysEquivalent,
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

/**
 * How this page shows and removes the in-app banner (attention-banner.ts). The app shell installs
 * it, so the connection plan's import of this module never pulls in the toast host.
 */
export type AttentionBannerPresenter = {
  show: (payload: AttentionNotifyPayload, thread: string, open: () => void) => void;
  clear: (thread: string) => void;
};

let bannerPresenter: AttentionBannerPresenter | null = null;

/** Installs the banner this page shows for rule 3; null removes it. */
export function installAttentionBannerPresenter(presenter: AttentionBannerPresenter | null): void {
  bannerPresenter = presenter;
}

/** This page's own system notifications, by thread, so a thread is replaced and cleared whole. */
const shownByThread = new Map<string, Set<Notification>>();
const shownAt = new WeakMap<Notification, number>();

function threadOf(payload: AttentionNotifyPayload): string {
  return payload.thread ?? payload.sessionKey ?? payload.category;
}

function showSystemNotification(
  payload: AttentionNotifyPayload,
  open: (payload: AttentionNotifyPayload) => void,
): Notification {
  const thread = threadOf(payload);
  // One notification per thread: the new alert replaces the one before it.
  for (const earlier of shownByThread.get(thread) ?? []) {
    earlier.close();
  }
  const notification = new Notification(payload.title, {
    body: payload.body,
    tag: payload.tag,
    icon: appIconUrl(),
    requireInteraction: payload.interruption === "time-sensitive",
  });
  shownByThread.set(thread, new Set([notification]));
  if (payload.at !== undefined) {
    shownAt.set(notification, payload.at);
  }
  listen(notification, "click", () => {
    notification.close();
    open(payload);
  });
  listen(notification, "close", () => shownByThread.get(thread)?.delete(notification));
  return notification;
}

export type AttentionNotifyResult = {
  outcome: AttentionOutcome;
  /** The system notification shown, for the `system` outcome on a client that shows one. */
  notification: Notification | null;
};

/** Shows an attention.notify event the way the shared rules say, or not at all. */
export async function handleAttentionNotifyEvent(
  value: unknown,
  readView: () => AttentionView = () => readDocumentAttentionView(),
  open: (payload: AttentionNotifyPayload) => void = (payload) => openAttentionNotification(payload),
): Promise<AttentionNotifyResult | null> {
  const payload = readAttentionNotifyPayload(value);
  if (!payload) {
    return null;
  }
  const outcome = attentionOutcomeFor(payload, readView());
  if (outcome === "banner") {
    bannerPresenter?.show(payload, threadOf(payload), () => open(payload));
    return { outcome, notification: null };
  }
  if (
    outcome !== "system" ||
    !supportsLocalAttentionNotifications() ||
    Notification.permission !== "granted" ||
    (await hasPushSubscription())
  ) {
    return { outcome, notification: null };
  }
  return { outcome, notification: showSystemNotification(payload, open) };
}

/**
 * Closes every notification of a session's thread, because the session is now viewed: this
 * page's banners and system notifications, and the service worker's Web Push ones.
 */
export async function clearAttentionThread(thread: string): Promise<void> {
  bannerPresenter?.clear(thread);
  for (const [shownThread, notifications] of shownByThread) {
    if (!areUiSessionKeysEquivalent(shownThread, thread)) {
      continue;
    }
    for (const notification of notifications) {
      notification.close();
    }
    shownByThread.delete(shownThread);
  }
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    for (const shown of (await registration?.getNotifications()) ?? []) {
      const data: unknown = shown.data;
      if (
        typeof data === "object" &&
        data !== null &&
        "thread" in data &&
        typeof data.thread === "string" &&
        areUiSessionKeysEquivalent(data.thread, thread)
      ) {
        shown.close();
      }
    }
  } catch {
    // A page without a service worker has nothing more to close.
  }
}

export function readAttentionWithdrawal(value: unknown): AttentionWithdrawal | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const thread = typeof record.thread === "string" ? record.thread : "";
  if (!thread || typeof record.at !== "number" || !Number.isSafeInteger(record.at)) {
    return null;
  }
  const tags = Array.isArray(record.tags)
    ? record.tags.filter((tag): tag is string => typeof tag === "string")
    : [];
  return { thread, tags, at: record.at };
}

/**
 * Closes what each withdrawal names and was shown at or before it: this page's banners and system
 * notifications here, and the service worker's Web Push ones, which the service worker closes.
 */
export async function applyAttentionWithdrawals(
  withdrawals: readonly AttentionWithdrawal[],
): Promise<void> {
  if (withdrawals.length === 0) {
    return;
  }
  for (const withdrawal of withdrawals) {
    bannerPresenter?.clear(withdrawal.thread);
    for (const [shownThread, notifications] of shownByThread) {
      for (const notification of notifications) {
        const named =
          areUiSessionKeysEquivalent(shownThread, withdrawal.thread) ||
          withdrawal.tags.includes(notification.tag);
        if (named && (shownAt.get(notification) ?? 0) <= withdrawal.at) {
          notification.close();
          notifications.delete(notification);
        }
      }
      if (notifications.size === 0) {
        shownByThread.delete(shownThread);
      }
    }
  }
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    registration?.active?.postMessage({
      type: "openclaw-attention-withdrawals",
      withdrawals,
    });
  } catch {
    // A page without a service worker has nothing more to close.
  }
}

export async function handleAttentionWithdrawEvent(value: unknown): Promise<void> {
  const withdrawal = readAttentionWithdrawal(value);
  if (withdrawal) {
    await applyAttentionWithdrawals([withdrawal]);
  }
}

/**
 * Clears a session's thread whenever this page comes to show it in front: on a session change,
 * and when the page returns to the front. Returns the stop.
 */
export function watchViewedAttentionThreads(
  subscribe: (listener: () => void) => () => void,
): () => void {
  let cleared: string | null = null;
  const check = () => {
    const view = readDocumentAttentionView();
    const viewed = attentionPageView(view).inFront ? view.sessionKey : null;
    if (viewed && viewed !== cleared) {
      void clearAttentionThread(viewed);
    }
    cleared = viewed;
  };
  const stops = [
    subscribe(check),
    listen(document, "visibilitychange", check),
    listen(window, "focus", check),
    listen(window, "blur", check),
  ];
  check();
  return () => {
    for (const stop of stops) {
      stop();
    }
  };
}
