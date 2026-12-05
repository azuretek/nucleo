import type { GatewayRecoveryRuntime } from "../../../gateway/server-instance-runtime.types.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export type RestartRecoveryResult =
  | { status: "ignored" }
  | { status: "handled"; retained?: { isCurrent: () => boolean; released?: Promise<void> } }
  | { status: "deferred" }
  | {
      status: "terminal";
      isRecoveryCurrent?: () => boolean;
      isChildSessionEffectsCurrent?: () => boolean;
      error: string;
      endedAt?: number;
      suppressSessionEffects?: boolean;
      /** The child session could not be read to verify the saved result's effects. */
      verificationFailed?: true;
    };

export type RestartRecoveryParams = {
  runId: string;
  entry: SubagentRunRecord;
  gatewayRuntime: GatewayRecoveryRuntime | undefined;
  isCurrent: (runId: string, entry: SubagentRunRecord) => boolean;
  isGatewayCurrent?: () => boolean;
  warn: (message: string, meta?: Record<string, unknown>) => void;
};
