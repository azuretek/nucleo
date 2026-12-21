/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attentionNotificationUrl,
  handleAttentionNotifyEvent,
  openAttentionNotification,
  readAttentionNotifyPayload,
  shouldShowAttentionNotification,
  type AttentionNotifyPayload,
} from "./local-attention-notifications.ts";

const SESSION = "agent:research:taxes";
const payload: AttentionNotifyPayload = {
  category: "agent-finished",
  title: "research replied · Taxes 2026",
  body: "Done. Open to read the reply.",
  tag: "openclaw-agent-finished-run-7",
  path: "chat/research/taxes?run=run-7",
  sessionKey: SESSION,
};

const originalNotification = globalThis.Notification;

afterEach(() => {
  globalThis.Notification = originalNotification;
  delete (window as { openclawShell?: unknown }).openclawShell;
  vi.restoreAllMocks();
});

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
  it("stays quiet only when the focused, visible window shows that session", () => {
    const focusedOn = (sessionKey: string | null) => ({ hidden: false, focused: true, sessionKey });
    expect(shouldShowAttentionNotification(payload, focusedOn(SESSION))).toBe(false);
    expect(shouldShowAttentionNotification(payload, focusedOn("agent:research:other"))).toBe(true);
    expect(shouldShowAttentionNotification(payload, focusedOn(null))).toBe(true);
    expect(
      shouldShowAttentionNotification(payload, {
        hidden: false,
        focused: false,
        sessionKey: SESSION,
      }),
    ).toBe(true);
    expect(
      shouldShowAttentionNotification(payload, {
        hidden: true,
        focused: true,
        sessionKey: SESSION,
      }),
    ).toBe(true);
  });

  it("shows one notification with the app icon and tag while unfocused, and none when focused on it", async () => {
    const shown = stubNotification();
    await handleAttentionNotifyEvent(payload, () => ({
      hidden: false,
      focused: true,
      sessionKey: SESSION,
    }));
    expect(shown).toHaveLength(0);

    await handleAttentionNotifyEvent(payload, () => ({
      hidden: false,
      focused: false,
      sessionKey: SESSION,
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
