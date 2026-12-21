import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sleepWithAbort } from "@openclaw/retry";
import {
  monotonicDeadlineAfter,
  remainingMonotonicMs,
} from "../../../../src/shared/monotonic-time.ts";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  isAgentDatabaseInspectionPendingError,
  resolveGatewayReadRetryDelayMs,
} from "../../lib/gateway-availability.ts";
import {
  type ChatGatewayBusyReason,
  gatewayUnavailableReason,
  isGatewayOverloadedError,
} from "../../lib/gateway-busy-reason.ts";
import { isGatewaySessionTargetChangedError } from "../../lib/gateway-errors.ts";

export const CHAT_HISTORY_RETRY_WINDOW_MS = 60_000;
/**
 * A read the Gateway answered busy (not starting, restarting or suspending) is retried at most
 * this many times, each one shown, then reported: retrying for the whole window only adds load
 * to a Gateway that has just said it is overloaded.
 */
export const CHAT_HISTORY_MAX_BUSY_RETRIES = 2;

/** Whether the Gateway or the network is the slow part, so the user is told which. */
export type ChatRequestSlowCause = "gateway" | "network";

export type ChatRequestSlowness = {
  cause: ChatRequestSlowCause;
  reason?: ChatGatewayBusyReason;
};

/** A visible retry of a slow history read; max is set only when the retries are counted. */
export type ChatHistoryRetryStatus = ChatRequestSlowness & {
  attempt: number;
  max?: number;
};

type RetryableChatReadError = GatewayRequestError | GatewayProtocolRequestTimeoutError;

/**
 * The Gateway is the slow part when it answered (busy, starting, restarting), or when the
 * socket still hears it but this request got no answer; otherwise the connection is slow or gone.
 */
export function classifyChatRequestSlowness(
  error: unknown,
  client?: { readonly connected: boolean; readonly needsWakeReconnect: boolean } | null,
): ChatRequestSlowness {
  if (error instanceof GatewayRequestError && error.gatewayCode === "UNAVAILABLE") {
    return { cause: "gateway", reason: gatewayUnavailableReason(error) };
  }
  if (error instanceof GatewayRequestError) {
    return { cause: "gateway" };
  }
  return client?.connected && !client.needsWakeReconnect
    ? { cause: "gateway", reason: "noAnswer" }
    : { cause: "network" };
}

/** One deadline and retry policy for tail, older-page, and speculative history reads. */
export async function retryChatHistoryRead<T>(options: {
  method: "chat.history" | "chat.startup";
  controller: AbortController;
  signal?: AbortSignal;
  isCurrent: () => boolean;
  request: (signal: AbortSignal) => Promise<T>;
  /** Each automatic retry, with the error that caused it and how many busy retries remain. */
  onRetry?: (error: unknown, attempt: number, busyRetry?: number) => void;
}): Promise<T> {
  const { controller, method } = options;
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  let lastRetryableError: unknown;
  const deadlineAt = monotonicDeadlineAfter(CHAT_HISTORY_RETRY_WINDOW_MS);
  const timeout = setTimeout(
    () =>
      controller.abort(
        isAgentDatabaseInspectionPendingError(lastRetryableError)
          ? lastRetryableError
          : new GatewayProtocolRequestTimeoutError(
              { method, timeoutMs: CHAT_HISTORY_RETRY_WINDOW_MS, requestSent: true },
              t("chat.historyRequestTimedOut"),
            ),
      ),
    CHAT_HISTORY_RETRY_WINDOW_MS,
  );
  const shouldRetry = () =>
    !signal.aborted && remainingMonotonicMs(deadlineAt) > 0 && options.isCurrent();
  try {
    for (let attempt = 0, busyRetries = 0; ; attempt += 1) {
      signal.throwIfAborted();
      try {
        return await options.request(signal);
      } catch (error) {
        if (!shouldRetry() || !isRetryableChatReadError(error, method)) {
          throw error;
        }
        const overloaded = isGatewayOverloadedError(error);
        if (overloaded && busyRetries >= CHAT_HISTORY_MAX_BUSY_RETRIES) {
          throw error;
        }
        if (overloaded) {
          busyRetries += 1;
        }
        lastRetryableError = error;
        options.onRetry?.(error, attempt + 1, overloaded ? busyRetries : undefined);
        await sleepWithAbort(resolveGatewayReadRetryDelayMs(error, attempt), signal);
        if (!shouldRetry()) {
          throw error;
        }
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export function isRetryableChatReadError(
  err: unknown,
  method: string,
): err is RetryableChatReadError {
  if (err instanceof GatewayProtocolRequestTimeoutError) {
    return err.method === method;
  }
  // A fresh subscription rechecks access; never replay a mutation or a denial.
  if (method === "sessions.messages.subscribe" && isChatSubscriptionTargetChanged(err)) {
    return true;
  }
  if (
    !(err instanceof GatewayRequestError) ||
    err.gatewayCode !== "UNAVAILABLE" ||
    !err.retryable
  ) {
    return false;
  }
  const detailMethod = asOptionalRecord(err.details)?.method;
  return typeof detailMethod !== "string" || detailMethod === method;
}

export function isChatSubscriptionTargetChanged(error: unknown): boolean {
  return (
    error instanceof GatewayRequestError &&
    isGatewaySessionTargetChangedError(error, "sessions.messages.subscribe")
  );
}

export function formatChatHistoryLoadError(error: unknown): string {
  if (isAgentDatabaseInspectionPendingError(error)) {
    return t("chat.agentDatabaseWarming");
  }
  return error instanceof GatewayProtocolRequestTimeoutError
    ? t("chat.historyRequestTimedOut")
    : formatUiError(error);
}
