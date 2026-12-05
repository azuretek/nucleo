import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import {
  chatHistoryRequests,
  retireInitialChatSnapshot,
  waitForInitialChatSnapshot,
} from "./chat-history-state.ts";
import type { ChatHistoryHost, ChatState } from "./chat-state-contract.ts";

describe("initial snapshot wait budget", () => {
  it.each(["expired", "deadline"])(
    "releases network at %s without retiring a current cache read",
    async (boundary) => {
      vi.useFakeTimers();
      try {
        const state = { sessionKey: "agent:main:cached" } as ChatHistoryHost;
        const read = createDeferred();
        const hydration = {
          sessionKey: state.sessionKey,
          promise: read.promise,
          readyAt: Date.now() - (boundary === "expired" ? 301 : 0),
        };
        chatHistoryRequests(state).initialSnapshotHydration = hydration;
        const wait = waitForInitialChatSnapshot(state);
        if (boundary === "deadline") {
          await vi.advanceTimersByTimeAsync(300);
          expect(await wait).toBe(true);
        } else {
          expect(wait).toBeUndefined();
        }
        expect(chatHistoryRequests(state).initialSnapshotHydration).toBe(hydration);
        retireInitialChatSnapshot(state as ChatState);
        expect(chatHistoryRequests(state).initialSnapshotHydration).toBeUndefined();
        read.resolve();
        await read.promise;
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
