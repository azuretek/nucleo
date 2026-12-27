/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ATTENTION_WITHDRAW_EVENT,
  handleAttentionWithdrawEvent,
} from "./local-attention-notifications.ts";

const SESSION = "agent:research:taxes";
const AT = 1_800_000_000_000;

afterEach(() => {
  Reflect.deleteProperty(navigator, "serviceWorker");
});

function serviceWorker() {
  const postMessage = vi.fn();
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: async () => ({ active: { postMessage } }) },
  });
  return postMessage;
}

describe("a withdraw the Gateway sends to an open page", () => {
  it("names the event the Gateway sends", () => {
    expect(ATTENTION_WITHDRAW_EVENT).toBe("attention.withdraw");
  });

  it("hands the withdrawal to the service worker, which closes its notifications", async () => {
    const postMessage = serviceWorker();
    await handleAttentionWithdrawEvent({
      thread: SESSION,
      tags: ["openclaw-question-q-1"],
      at: AT,
    });
    expect(postMessage).toHaveBeenCalledWith({
      type: "openclaw-attention-withdrawals",
      withdrawals: [{ thread: SESSION, tags: ["openclaw-question-q-1"], at: AT }],
    });
  });

  it("ignores a malformed withdraw", async () => {
    const postMessage = serviceWorker();
    await handleAttentionWithdrawEvent({ tags: ["x"], at: AT });
    await handleAttentionWithdrawEvent({ thread: SESSION, tags: [] });
    expect(postMessage).not.toHaveBeenCalled();
  });
});
