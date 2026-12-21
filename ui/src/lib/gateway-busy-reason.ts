import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  GATEWAY_RESTART_UNAVAILABLE_REASON,
  GATEWAY_SUSPEND_UNAVAILABLE_REASON,
} from "../../../packages/gateway-protocol/src/restart-unavailable.ts";
import { GATEWAY_STARTUP_UNAVAILABLE_REASON } from "../../../packages/gateway-protocol/src/startup-unavailable.ts";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";

/** Why the Gateway is the slow part, as far as its answer (or its silence) says. */
export type ChatGatewayBusyReason =
  | "starting"
  | "restarting"
  | "suspending"
  | "agentStarting"
  | "overloaded"
  | "noAnswer";

/** Why an UNAVAILABLE answer was given: starting, restarting, suspending or plain busy. */
export function gatewayUnavailableReason(error: GatewayRequestError): ChatGatewayBusyReason {
  const details = asOptionalRecord(error.details);
  if (details?.code === "agent-database-inspection-pending") {
    return "agentStarting";
  }
  switch (details?.reason) {
    case GATEWAY_STARTUP_UNAVAILABLE_REASON:
      return "starting";
    case GATEWAY_RESTART_UNAVAILABLE_REASON:
      return "restarting";
    case GATEWAY_SUSPEND_UNAVAILABLE_REASON:
      return "suspending";
    default:
      return "overloaded";
  }
}

/** A busy answer, as opposed to a Gateway that is starting, restarting or suspending. */
export function isGatewayOverloadedError(error: unknown): error is GatewayRequestError {
  return (
    error instanceof GatewayRequestError &&
    error.gatewayCode === "UNAVAILABLE" &&
    error.retryable &&
    gatewayUnavailableReason(error) === "overloaded"
  );
}
