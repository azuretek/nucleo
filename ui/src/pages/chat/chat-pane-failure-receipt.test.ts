/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewaySessionRow } from "../../api/types.ts";
import { createMountedPanes, refreshPane } from "./chat-pane-mounted.test-support.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
vi.mock("../../markdown/index.ts", () => ({
  renderMarkdown: (text: string) => text,
  renderMarkdownAsync: async (text: string) => text,
  renderMarkdownStream: (text: string) => text,
  warmMarkdownHighlighter: async () => {},
}));
beforeEach(installTranscriptDomMocks);
afterEach(resetTranscriptTestDom);
describe("late failure receipt publication", () => {
  it("refreshes a busy failure receipt published after the terminal retired the run", async () => {
    const row: GatewaySessionRow = {
      key: "agent:main:late-failure",
      agentId: "main",
      sessionId: "late-failure",
      kind: "direct",
      updatedAt: 1,
      hasActiveRun: false,
      status: "failed",
    };
    const { sessions, mount, emitGatewayEvent } = createMountedPanes([row]);
    await sessions.refresh({ agentId: "main", force: true });
    const pane = mount(row.key);
    await refreshPane(pane);
    expect(pane.state.chatRunId).toBeNull();
    await vi.dynamicImportSettled();
    const request = vi.spyOn(pane.state.client!, "request");
    const before = request.mock.calls.filter(
      ([method]) => method === "chat.history" || method === "chat.startup",
    ).length;
    emitGatewayEvent("sessions.changed", {
      sessionKey: row.key,
      agentId: "main",
      sessionId: row.sessionId,
      reason: "chat.dispatch-error",
      session: { ...row, updatedAt: 2 },
    });
    await vi.dynamicImportSettled();
    expect(
      request.mock.calls.filter(
        ([method]) => method === "chat.history" || method === "chat.startup",
      ).length,
    ).toBeGreaterThan(before);
  });
});
