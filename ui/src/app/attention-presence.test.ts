/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ATTENTION_PRESENCE_HEARTBEAT_MS,
  ATTENTION_PRESENCE_METHOD,
  SHELL_VISIBILITY_EVENT,
  startAttentionPresence,
  type ShellVisibilityDetail,
} from "./attention-presence.ts";

let visibility: DocumentVisibilityState = "visible";
let stop: (() => void) | undefined;

function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  document.dispatchEvent(new Event("visibilitychange"));
}

function start() {
  const reports: boolean[] = [];
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    expect(method).toBe(ATTENTION_PRESENCE_METHOD);
    reports.push(params.visible as boolean);
    return { visible: params.visible };
  });
  stop = startAttentionPresence({ request });
  return { reports, request };
}

beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
});

afterEach(() => {
  stop?.();
  stop = undefined;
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
