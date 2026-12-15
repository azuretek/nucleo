// @vitest-environment jsdom
import { createComponent } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatItem } from "../../../lib/chat/chat-types.ts";
import { cleanupSolid, mountSolid } from "../../../test-helpers/mount-solid.ts";
import { projectFailedTurnResolutions } from "../chat-failed-turn.ts";
import { projectChatSystemNotice } from "../chat-system-notice.ts";
import { ChatNotice } from "./chat-notice-view.tsx";

type Notice = Extract<ChatItem, { kind: "notice" }>;
type Recovery = Parameters<typeof ChatNotice>[0]["recovery"];

const busy = (runId: string, retryable = true): Notice => ({
  kind: "notice",
  key: `failure-${runId}`,
  text: "",
  timestamp: 1,
  runError: {
    runId,
    summary: "This message did not run because the Gateway was too busy to start it.",
    ...(retryable ? { retryable: true as const } : {}),
  },
});

function draw(item: Notice, recovery: Recovery) {
  const view = mountSolid(() => createComponent(ChatNotice, { item, recovery }));
  const buttons = [
    ...view.container.querySelectorAll<HTMLButtonElement>("[data-failed-turn-actions] button"),
  ];
  return { view, buttons };
}

afterEach(() => {
  cleanupSolid();
});

describe("a turn the Gateway was too busy to start", () => {
  it("offers Retry and Cancel, and reports which the user chose", () => {
    const onFailedTurn = vi.fn();
    const { buttons } = draw(busy("run-1"), { onFailedTurn });
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(["Retry", "Cancel"]);
    buttons[0]?.click();
    buttons[1]?.click();
    expect(onFailedTurn.mock.calls).toEqual([
      ["run-1", "retry"],
      ["run-1", "cancel"],
    ]);
  });

  it("stops offering them once the turn was retried or cancelled", () => {
    const [resolution] = projectChatSystemNotice({
      kind: "message",
      key: "resolution",
      message: {
        role: "custom",
        customType: "run-failed-resolution",
        content: "Retrying this message.",
        details: { runId: "run-1", action: "retry" },
        timestamp: 2,
      },
    });
    expect(resolution).toMatchObject({
      kind: "notice",
      text: "Retrying this message.",
      failedTurnResolution: { runId: "run-1", action: "retry" },
    });
    const [answered, open] = projectFailedTurnResolutions([
      busy("run-1"),
      busy("run-2"),
      resolution!,
    ]) as Notice[];
    expect(answered?.runError?.retryable).toBeUndefined();
    expect(open?.runError?.retryable).toBe(true);
    expect(draw(answered!, { onFailedTurn: vi.fn() }).buttons).toEqual([]);
  });

  it("offers nothing for a failure that is not retryable, or while a run is active", () => {
    expect(draw(busy("run-3", false), { onFailedTurn: vi.fn() }).buttons).toEqual([]);
    expect(draw(busy("run-4"), { onFailedTurn: vi.fn(), runActive: true }).buttons).toEqual([]);
  });
});
