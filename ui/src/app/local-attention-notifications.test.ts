/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ATTENTION_RULE_CASES,
  SESSION_A,
  SESSION_B,
} from "../../../src/shared/attention-rules.test-fixtures.js";
import { clearAttentionBanners, showAttentionBanner } from "./attention-banner.ts";
import { resetShownAttentionSessionForTest, showAttentionSession } from "./attention-view.ts";
import {
  attentionNotificationUrl,
  attentionOutcomeFor,
  clearAttentionThread,
  handleAttentionNotifyEvent,
  installAttentionBannerPresenter,
  openAttentionNotification,
  readAttentionNotifyPayload,
  watchViewedAttentionThreads,
  type AttentionNotifyPayload,
  type AttentionView,
} from "./local-attention-notifications.ts";

const toasts = vi.hoisted(() => ({
  shown: [] as Array<Record<string, unknown>>,
}));
// The banner is a toast; capture it rather than render the toast host.
vi.mock("../lib/toast.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/toast.ts")>()),
  showToast: (options: Record<string, unknown>) => {
    toasts.shown.push(options);
    return true;
  },
}));

const SESSION = "agent:research:taxes";
const payload: AttentionNotifyPayload = {
  category: "agent-finished",
  title: "Taxes 2026 · research",
  body: "Reply ready",
  tag: "openclaw-agent-finished-run-7",
  path: "chat/research/taxes?run=run-7",
  sessionKey: SESSION,
};

const originalNotification = globalThis.Notification;

beforeEach(() => {
  toasts.shown.length = 0;
  installAttentionBannerPresenter({ show: showAttentionBanner, clear: clearAttentionBanners });
});

afterEach(() => {
  globalThis.Notification = originalNotification;
  delete (window as { openclawShell?: unknown }).openclawShell;
  resetShownAttentionSessionForTest();
  installAttentionBannerPresenter(null);
  vi.restoreAllMocks();
});

/** A view the page reads: in front means visible and focused. */
function viewOf(
  inFront: boolean,
  sessionKey: string | null | undefined,
  atLatest?: boolean,
): AttentionView {
  return {
    hidden: !inFront,
    focused: inFront,
    sessionKey: sessionKey ?? null,
    atLatest: atLatest ?? true,
  };
}

function stubNotification() {
  const shown: Array<{
    title: string;
    options: NotificationOptions;
    instance: { clickListener?: () => void; close: () => void };
  }> = [];
  class FakeNotification {
    static permission = "granted";
    clickListener?: () => void;
    close = vi.fn();
    addEventListener = vi.fn((type: string, listener: () => void) => {
      if (type === "click") {
        this.clickListener = listener;
      }
    });
    constructor(title: string, options: NotificationOptions) {
      shown.push({ title, options, instance: this });
    }
  }
  globalThis.Notification = FakeNotification as unknown as typeof Notification;
  return shown;
}

describe("attention notifications without Web Push", () => {
  it("shows one notification with the app icon and tag while unfocused, and none when focused on it", async () => {
    const shown = stubNotification();
    await handleAttentionNotifyEvent(payload, () => viewOf(true, SESSION));
    expect(shown).toHaveLength(0);

    await handleAttentionNotifyEvent(payload, () => ({
      hidden: false,
      focused: false,
      sessionKey: SESSION,
      atLatest: true,
    }));
    expect(shown).toHaveLength(1);
    expect(shown[0]?.title).toBe(payload.title);
    expect(shown[0]?.options).toMatchObject({ body: payload.body, tag: payload.tag });
    expect(String(shown[0]?.options.icon)).toMatch(/apple-touch-icon\.png$/u);
    expect(typeof shown[0]?.instance.clickListener).toBe("function");
  });

  it("focuses the window, asks the shell to raise it, and opens the exact path on click", () => {
    const focusWindow = vi.fn();
    (window as { openclawShell?: unknown }).openclawShell = { focusWindow };
    const focus = vi.spyOn(window, "focus").mockImplementation(() => undefined);
    const navigate = vi.fn();
    openAttentionNotification(payload, navigate);
    expect(focus).toHaveBeenCalled();
    expect(focusWindow).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith(attentionNotificationUrl(payload.path));
    expect(new URL(navigate.mock.calls[0]?.[0] as string).search).toBe("?run=run-7");
  });

  it("opens approvals and questions on their own pages", () => {
    expect(new URL(attentionNotificationUrl("approve/appr-1")).pathname).toMatch(
      /\/approve\/appr-1$/u,
    );
    expect(new URL(attentionNotificationUrl("ask/q-1")).pathname).toMatch(/\/ask\/q-1$/u);
  });

  it("ignores malformed events", () => {
    expect(readAttentionNotifyPayload({ title: "x" })).toBeNull();
    expect(readAttentionNotifyPayload(null)).toBeNull();
    expect(readAttentionNotifyPayload({ ...payload, path: "/ask/q-1" })?.path).toBe("ask/q-1");
  });
});

describe("attention on the Control UI, per session", () => {
  // The shared cases: what this page does for each, by the same rules the Gateway uses.
  for (const rule of ATTENTION_RULE_CASES.filter((testCase) => testCase.view)) {
    it(`rule ${rule.rule}: ${rule.name}`, async () => {
      const shown = stubNotification();
      const view = viewOf(rule.view?.inFront ?? false, rule.view?.sessionKey, rule.view?.atLatest);
      const alert = {
        ...payload,
        ...(rule.sessionKey ? { sessionKey: rule.sessionKey } : { sessionKey: undefined }),
        thread: rule.sessionKey ?? "agent-finished",
      };
      expect(attentionOutcomeFor(alert, view)).toBe(rule.outcome);
      await expect(handleAttentionNotifyEvent(alert, () => view)).resolves.toMatchObject({
        outcome: rule.outcome,
      });
      // Rule 3 is the in-app banner and nothing else; rule 4 the system notification alone.
      expect(toasts.shown).toHaveLength(rule.outcome === "banner" ? 1 : 0);
      expect(shown).toHaveLength(rule.outcome === "system" ? 1 : 0);
    });
  }

  it("rule 3: the banner opens the exact item, and a new alert in its thread replaces it", async () => {
    const open = vi.fn();
    const alert = { ...payload, sessionKey: SESSION_B, thread: SESSION_B, path: "ask/q-1" };
    await handleAttentionNotifyEvent(alert, () => viewOf(true, SESSION_A), open);
    await handleAttentionNotifyEvent(
      { ...alert, interruption: "time-sensitive" },
      () => viewOf(true, SESSION_A),
      open,
    );
    expect(toasts.shown).toHaveLength(2);
    const [first, second] = toasts.shown as Array<{
      message: string;
      dedupeKey: string;
      placement: string;
      actionPrimary: boolean;
      signal: AbortSignal;
      onAction: () => void;
    }>;
    expect(first).toMatchObject({ message: alert.title, placement: "top-right" });
    expect(second?.dedupeKey).toBe(first?.dedupeKey);
    expect(first?.signal.aborted).toBe(true);
    expect(second?.actionPrimary).toBe(true);
    second?.onAction();
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ path: "ask/q-1" }));
  });

  it("rule 5: a system notification replaces the one before it in its thread, and an approval stays up", async () => {
    const shown = stubNotification();
    const away = () => viewOf(false, null);
    await handleAttentionNotifyEvent({ ...payload, thread: SESSION }, away);
    await handleAttentionNotifyEvent(
      {
        ...payload,
        category: "approval-requested",
        tag: "openclaw-approval-appr-1",
        thread: SESSION,
        interruption: "time-sensitive",
      },
      away,
    );
    expect(shown).toHaveLength(2);
    expect(shown[0]?.instance.close).toHaveBeenCalled();
    expect(shown[1]?.options.requireInteraction).toBe(true);
    expect(shown[0]?.options.requireInteraction).toBe(false);
  });

  it("rule 5: viewing a session clears its thread: banners, this page's and the service worker's notifications", async () => {
    const shown = stubNotification();
    await handleAttentionNotifyEvent({ ...payload, thread: SESSION }, () => viewOf(false, null));
    await handleAttentionNotifyEvent({ ...payload, sessionKey: SESSION_B, thread: SESSION_B }, () =>
      viewOf(true, SESSION_A),
    );
    const worker = [
      { data: { thread: SESSION }, close: vi.fn() },
      { data: { thread: "agent:research:other" }, close: vi.fn() },
      { data: null, close: vi.fn() },
    ];
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { getRegistration: async () => ({ getNotifications: async () => worker }) },
    });
    try {
      await clearAttentionThread(SESSION);
      expect(shown[0]?.instance.close).toHaveBeenCalled();
      expect(worker.map(({ close }) => close.mock.calls.length)).toEqual([1, 0, 0]);
      const banner = toasts.shown[0] as { signal: AbortSignal };
      expect(banner.signal.aborted).toBe(false);
      await clearAttentionThread(SESSION_B);
      expect(banner.signal.aborted).toBe(true);
    } finally {
      Reflect.deleteProperty(navigator, "serviceWorker");
    }
  });

  it("rule 5: clears a session's thread when the page comes to show it in front", async () => {
    stubNotification();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await handleAttentionNotifyEvent({ ...payload, sessionKey: SESSION_B, thread: SESSION_B }, () =>
      viewOf(true, SESSION_A),
    );
    const banner = toasts.shown[0] as { signal: AbortSignal };
    const listeners = new Set<() => void>();
    const stop = watchViewedAttentionThreads((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    try {
      expect(banner.signal.aborted).toBe(false);
      showAttentionSession(SESSION_B);
      for (const listener of listeners) {
        listener();
      }
      expect(banner.signal.aborted).toBe(true);
    } finally {
      stop();
    }
  });
});
