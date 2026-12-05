import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayRequestError, type GatewayBrowserClient } from "../../api/gateway.ts";
import { requestSharedHistory } from "./chat-history-request.ts";
import {
  CHAT_HISTORY_MAX_RETRIES,
  classifyChatRequestSlowCause,
  isSupersededHistoryRead,
  type ChatHistoryRetryStatus,
} from "./chat-history-retry.ts";
import { retryableGatewayDelayMs } from "./chat-outbox-retry.ts";

const busy = () =>
  new GatewayRequestError({
    code: "UNAVAILABLE",
    message:
      "session history is busy: the read waited 5 s behind other reads and did not start; try again",
    retryable: true,
    retryAfterMs: 250,
    details: { method: "chat.history", reason: "worker_queue" },
  });

afterEach(() => {
  vi.useRealTimers();
});

describe("a slow or busy gateway, as the Control UI sees it", () => {
  it("retries a busy history read a few times, visibly, then reports it", async () => {
    vi.useFakeTimers();
    const request = vi.fn(async () => {
      throw busy();
    });
    // SAFETY: The history request reads only request() and the connection health.
    const client = { request, needsWakeReconnect: false } as unknown as GatewayBrowserClient;
    const statuses: Array<ChatHistoryRetryStatus | undefined> = [];
    const read = requestSharedHistory(
      null,
      client,
      "history-key",
      "chat.history",
      "agent:main:main",
      undefined,
      {},
      { isCurrent: () => true, onRetry: (status) => statuses.push(status) },
    );
    const settled = read.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await settled).toBeInstanceOf(GatewayRequestError);
    // One read and two retries, not a retry every 250 ms for a minute.
    expect(request).toHaveBeenCalledTimes(1 + CHAT_HISTORY_MAX_RETRIES);
    expect(statuses).toEqual([
      { attempt: 1, max: 2, cause: "gateway" },
      { attempt: 2, max: 2, cause: "gateway" },
      undefined,
    ]);
  });

  it("says whether the gateway or the connection is the slow part", () => {
    expect(classifyChatRequestSlowCause(busy(), { needsWakeReconnect: true })).toBe("gateway");
    const timedOut = new Error("Chat history request timed out.");
    expect(classifyChatRequestSlowCause(timedOut, { needsWakeReconnect: false })).toBe("gateway");
    expect(classifyChatRequestSlowCause(timedOut, { needsWakeReconnect: true })).toBe("network");
    expect(classifyChatRequestSlowCause(timedOut, null)).toBe("network");
  });

  it("treats a read replaced by a newer one from the same connection as stale, not failed", () => {
    expect(
      isSupersededHistoryRead(
        new GatewayRequestError({
          code: "UNAVAILABLE",
          message: "a newer history read for this session replaced this one",
          retryable: false,
          details: { method: "chat.history", reason: "superseded" },
        }),
      ),
    ).toBe(true);
    expect(isSupersededHistoryRead(busy())).toBe(false);
  });

  it("backs background retries off a gateway that said it is busy", () => {
    expect(retryableGatewayDelayMs(busy())).toBe(2_000);
    expect(
      retryableGatewayDelayMs(
        new GatewayRequestError({
          code: "UNAVAILABLE",
          message: "x",
          retryable: true,
          retryAfterMs: 250,
        }),
      ),
    ).toBe(250);
  });
});
