import { AsyncLocalStorage } from "node:async_hooks";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

/** The request a piece of work runs for, so pool and request logs can name it. */
export type GatewayRequestLogContext = {
  method: string;
  connId: string;
  /** The request frame id, so work issued by one request can be told from a newer request's. */
  requestId?: string;
  sessionKey?: string;
};

const storage = new AsyncLocalStorage<GatewayRequestLogContext>();
const MAX_SESSION_KEY_LENGTH = 160;

export function runWithGatewayRequestLogContext<T>(
  context: GatewayRequestLogContext,
  run: () => T,
): T {
  return storage.run(context, run);
}

export function getGatewayRequestLogContext(): GatewayRequestLogContext | undefined {
  return storage.getStore();
}

/** Reads the session a request targets from its params, without trusting their shape. */
export function readGatewayRequestSessionKey(params: unknown): string | undefined {
  const record = asOptionalRecord(params);
  const value = record?.sessionKey ?? record?.key;
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, MAX_SESSION_KEY_LENGTH) : undefined;
}
