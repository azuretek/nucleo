import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleChatSelectionPointerUp, removeChatSelectionPopup } from "./chat-selection-popup.tsx";

const toasts = vi.hoisted(() => [] as Array<{ severity: string; message: string }>);
vi.mock("../../../lib/toast.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/toast.ts")>()),
  showToast: (options: { severity: string; message: string }) => {
    toasts.push(options);
    return true;
  },
}));

const writeText = vi.fn<(text: string) => Promise<void>>();

beforeAll(() => {
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(100, 100, 100, 20),
  });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
});
afterAll(() => {
  delete (Range.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
  delete (navigator as { clipboard?: unknown }).clipboard;
});

async function openToolbar(text: string, end: number) {
  const thread = document.body.appendChild(document.createElement("div"));
  thread.className = "chat-thread";
  thread.innerHTML =
    '<div class="chat-bubble" data-message-id="assistant-1"><div class="chat-text"></div></div>';
  const body = thread.querySelector(".chat-text")!;
  body.textContent = text;
  const range = document.createRange();
  range.setStart(body.firstChild!, 0);
  range.setEnd(body.firstChild!, end);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
  handleChatSelectionPointerUp({ currentTarget: thread } as unknown as PointerEvent, {
    paneId: "pane-a",
    onAskSideChat: vi.fn(),
    onAskNewSession: vi.fn(),
  });
  vi.runAllTimers();
  await vi.dynamicImportSettled();
  return document.querySelector<HTMLElement>(".chat-selection-popup");
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  removeChatSelectionPopup();
  window.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
  writeText.mockReset();
  toasts.length = 0;
  vi.useRealTimers();
});

describe("chat selection toolbar Copy", () => {
  it("offers Copy first, on a toolbar a native shell can recognize", async () => {
    const popup = await openToolbar("Copy this passage", 4);
    expect(popup?.hasAttribute("data-chat-selection-toolbar")).toBe(true);
    expect([...popup!.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "Copy",
      "Ask in side chat",
      "New session",
    ]);
  });

  it("copies exactly the selected text, confirms it, and dismisses the toolbar", async () => {
    writeText.mockResolvedValue(undefined);
    const popup = await openToolbar("Review the deployment checklist.", 21);
    popup!.querySelector("button")!.click();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("Review the deployment");
    expect(document.querySelector(".chat-selection-popup")).toBeNull();
    expect(window.getSelection()?.isCollapsed).toBe(true);
    await vi.waitFor(() => expect(toasts).toEqual([{ severity: "success", message: "Copied" }]));
  });

  it("says the copy failed when neither the clipboard nor the fallback takes it", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    const popup = await openToolbar("Not allowed here", 3);
    popup!.querySelector("button")!.click();
    await vi.waitFor(() =>
      expect(toasts).toEqual([{ severity: "error", message: "Couldn’t copy. Try again." }]),
    );
    expect(document.querySelector(".chat-selection-popup")).toBeNull();
  });
});
