/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ATTENTION_WITHDRAW_EVENT,
  handleAttentionWithdrawEvent,
} from "./local-attention-notifications.ts";

const SESSION = "agent:research:taxes";

afterEach(() => {
  Reflect.deleteProperty(navigator, "serviceWorker");
});

describe("a withdraw the Gateway sends to an open page", () => {
  it("names the event the Gateway sends", () => {
    expect(ATTENTION_WITHDRAW_EVENT).toBe("attention.withdraw");
  });

  it("closes this browser's notifications for the viewed thread and its tags only", async () => {
    const shown = [
      { tag: "openclaw-agent-finished-run-7", data: { thread: SESSION }, close: vi.fn() },
      { tag: "openclaw-question-q-1", data: null, close: vi.fn() },
      {
        tag: "openclaw-agent-finished-run-8",
        data: { thread: "agent:research:other" },
        close: vi.fn(),
      },
    ];
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { getRegistration: async () => ({ getNotifications: async () => shown }) },
    });
    await handleAttentionWithdrawEvent({ thread: SESSION, tags: ["openclaw-question-q-1"] });
    expect(shown.map(({ close }) => close.mock.calls.length)).toEqual([1, 1, 0]);
  });

  it("ignores a malformed withdraw", async () => {
    const getRegistration = vi.fn();
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { getRegistration },
    });
    await handleAttentionWithdrawEvent({ tags: ["x"] });
    expect(getRegistration).not.toHaveBeenCalled();
  });
});
