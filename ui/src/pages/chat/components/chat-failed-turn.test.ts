/* @vitest-environment jsdom */

import { render } from "lit";
import { describe, expect, it, vi } from "vitest";
import { collectOpenFailedTurnRunIds, renderFailedTurnActions } from "./chat-failed-turn.ts";

const busy = (runId: string) => ({
  role: "custom",
  customType: "run-failed-before-reply",
  content: "This message did not run because the server was too busy to start it.",
  details: { runId, errorKind: "worker_busy", retryable: true },
});

describe("a turn the server was too busy to start", () => {
  it("offers Retry and Cancel, and reports which the user chose", () => {
    const onFailedTurn = vi.fn();
    const container = document.createElement("div");
    render(
      renderFailedTurnActions([{ message: busy("run-1") }], {
        onFailedTurn,
        openFailedTurnRunIds: new Set(["run-1"]),
      }),
      container,
    );
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(["Retry", "Cancel"]);
    buttons[0]?.click();
    buttons[1]?.click();
    expect(onFailedTurn.mock.calls).toEqual([
      ["run-1", "retry"],
      ["run-1", "cancel"],
    ]);
  });

  it("stops offering them once the turn was retried or cancelled", () => {
    const messages = [
      busy("run-1"),
      busy("run-2"),
      {
        role: "custom",
        customType: "run-failed-resolution",
        details: { runId: "run-1", action: "retry" },
      },
    ];
    const open = collectOpenFailedTurnRunIds(messages);
    expect([...open]).toEqual(["run-2"]);
    const container = document.createElement("div");
    render(
      renderFailedTurnActions([{ message: busy("run-1") }], {
        onFailedTurn: vi.fn(),
        openFailedTurnRunIds: open,
      }),
      container,
    );
    expect(container.querySelector("button")).toBeNull();
  });

  it("offers nothing for a failure that is not retryable", () => {
    const container = document.createElement("div");
    render(
      renderFailedTurnActions(
        [
          {
            message: {
              role: "custom",
              customType: "run-failed-before-reply",
              details: { runId: "run-3" },
            },
          },
        ],
        { onFailedTurn: vi.fn(), openFailedTurnRunIds: new Set(["run-3"]) },
      ),
      container,
    );
    expect(container.querySelector("button")).toBeNull();
  });
});
