/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ATTENTION_PRESENCE_HEARTBEAT_MS,
  ATTENTION_PRESENCE_METHOD,
  SHELL_VISIBILITY_EVENT,
  startAttentionPresence,
  type AttentionPresenceParams,
  type ShellVisibilityDetail,
} from "./attention-presence.ts";
import {
  registerAttentionLatestReader,
  resetShownAttentionSessionForTest,
  showAttentionSession,
} from "./attention-view.ts";

let visibility: DocumentVisibilityState = "visible";
let stop: (() => void) | undefined;

function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  document.dispatchEvent(new Event("visibilitychange"));
}

let focused = true;

function start(options: Parameters<typeof startAttentionPresence>[1] = {}) {
  const reports: boolean[] = [];
  const sent: AttentionPresenceParams[] = [];
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    expect(method).toBe(ATTENTION_PRESENCE_METHOD);
    reports.push(params.visible as boolean);
    sent.push(params as AttentionPresenceParams);
    return { visible: params.visible };
  });
  stop = startAttentionPresence({ request }, options);
  return { reports, request, sent };
}

beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  focused = true;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
});

afterEach(() => {
  stop?.();
  stop = undefined;
  resetShownAttentionSessionForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("attention presence", () => {
  it("reports a visible page at once, and again while it stays visible", () => {
    const { reports } = start();
    expect(reports).toEqual([true]);
    vi.advanceTimersByTime(ATTENTION_PRESENCE_HEARTBEAT_MS * 3);
    expect(reports).toEqual([true, true, true, true]);
  });

  it("reports hidden when the document is hidden, and stops repeating", () => {
    const { reports } = start();
    setVisibility("hidden");
    expect(reports).toEqual([true, false]);
    vi.advanceTimersByTime(ATTENTION_PRESENCE_HEARTBEAT_MS * 3);
    expect(reports).toEqual([true, false]);
    setVisibility("visible");
    expect(reports).toEqual([true, false, true]);
  });

  it("reports hidden when the page is hidden away or frozen", () => {
    const { reports } = start();
    window.dispatchEvent(new Event("pagehide"));
    document.dispatchEvent(new Event("freeze"));
    expect(reports).toEqual([true, false, false]);
    vi.advanceTimersByTime(ATTENTION_PRESENCE_HEARTBEAT_MS * 2);
    expect(reports).toEqual([true, false, false]);
  });

  it("takes a native shell's word that the app went to the background, and hands back the send", async () => {
    const { reports } = start();
    const detail: ShellVisibilityDetail = { visible: false };
    window.dispatchEvent(new CustomEvent(SHELL_VISIBILITY_EVENT, { detail }));
    // The document still reads visible: a web view is not always told it went to the background.
    expect(visibility).toBe("visible");
    expect(reports).toEqual([true, false]);
    await expect(detail.reported).resolves.toBe(true);
    vi.advanceTimersByTime(ATTENTION_PRESENCE_HEARTBEAT_MS * 2);
    expect(reports).toEqual([true, false]);

    window.dispatchEvent(new CustomEvent(SHELL_VISIBILITY_EVENT, { detail: { visible: true } }));
    expect(reports).toEqual([true, false, true]);
    window.dispatchEvent(new CustomEvent(SHELL_VISIBILITY_EVENT, { detail: { visible: "no" } }));
    expect(reports).toEqual([true, false, true]);
  });

  it("says nothing after it is stopped", () => {
    const { reports } = start();
    stop?.();
    setVisibility("hidden");
    vi.advanceTimersByTime(ATTENTION_PRESENCE_HEARTBEAT_MS * 2);
    expect(reports).toEqual([true]);
  });

  it("resolves a shell's wait with false when the Gateway refuses the report", async () => {
    stop = startAttentionPresence({
      request: async () => {
        throw new Error("unavailable");
      },
    });
    const detail: ShellVisibilityDetail = { visible: false };
    window.dispatchEvent(new CustomEvent(SHELL_VISIBILITY_EVENT, { detail }));
    await expect(detail.reported).resolves.toBe(false);
  });
});

describe("attention presence, per session", () => {
  it("reports the session its chat shows and whether the latest message is in view", () => {
    let atLatest = true;
    registerAttentionLatestReader("main", () => atLatest);
    registerAttentionLatestReader("agent:main:other", () => true);
    showAttentionSession("main");
    const { sent } = start({
      resolveSessionKey: (key) => (key === "main" ? "agent:main:main" : key),
    });
    expect(sent).toEqual([{ visible: true, sessionKey: "agent:main:main", atLatest: true }]);

    // Scrolling up is read on the next report; the Gateway treats it the same as at the latest.
    atLatest = false;
    vi.advanceTimersByTime(ATTENTION_PRESENCE_HEARTBEAT_MS);
    expect(sent.at(-1)).toEqual({ visible: true, sessionKey: "agent:main:main", atLatest: false });

    // Switching session and leaving the chat each report at once.
    const before = sent.length;
    showAttentionSession("agent:main:other");
    showAttentionSession(null);
    expect(sent.slice(before)).toEqual([
      { visible: true, sessionKey: "agent:main:other", atLatest: true },
      { visible: true, sessionKey: null, atLatest: true },
    ]);
  });

  it("reports a window that lost focus as not in front, and says nothing when nothing changed", () => {
    const { sent } = start();
    window.dispatchEvent(new Event("focus"));
    expect(sent).toHaveLength(1);
    focused = false;
    window.dispatchEvent(new Event("blur"));
    expect(sent.at(-1)).toMatchObject({ visible: false });
    vi.advanceTimersByTime(ATTENTION_PRESENCE_HEARTBEAT_MS * 2);
    expect(sent).toHaveLength(2);
  });
});
