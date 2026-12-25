// The in-app banner for an alert about something other than what is on screen (rule 3 in
// src/shared/attention-rules.ts): a notice at the top of the window, in the lane for arrivals the
// person did not trigger, with an action that opens the exact approval, question or reply. It
// leaves on its own after a few seconds, or with an upward swipe, as every toast does. One banner
// per session thread: a new alert in a thread replaces the one before it, and viewing the session
// removes it.
import { t } from "../i18n/index.ts";
import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
import { showToast } from "../lib/toast.ts";

type BannerPayload = {
  title: string;
  body: string;
  interruption?: "time-sensitive" | "active";
};

const bannersByThread = new Map<string, AbortController>();

/** Shows the banner for one alert in `thread`; `open` opens the item it names. */
export function showAttentionBanner(
  payload: BannerPayload,
  thread: string,
  open: () => void,
): boolean {
  bannersByThread.get(thread)?.abort();
  const controller = new AbortController();
  bannersByThread.set(thread, controller);
  const forget = () => {
    if (bannersByThread.get(thread) === controller) {
      bannersByThread.delete(thread);
    }
  };
  return showToast({
    message: payload.title,
    ...(payload.body ? { description: payload.body } : {}),
    dedupeKey: `attention-banner:${thread}`,
    placement: "top-right",
    severity: "info",
    actionLabel: t("attention.bannerOpen"),
    // An approval or a question is the next step the person owes.
    actionPrimary: payload.interruption === "time-sensitive",
    onAction: () => {
      forget();
      open();
    },
    onDismiss: forget,
    dismissible: true,
    signal: controller.signal,
  });
}

/** Removes the banners of a session's thread, because the session is now viewed. */
export function clearAttentionBanners(thread: string): void {
  for (const [shownThread, controller] of bannersByThread) {
    if (areUiSessionKeysEquivalent(shownThread, thread)) {
      controller.abort();
      bannersByThread.delete(shownThread);
    }
  }
}
