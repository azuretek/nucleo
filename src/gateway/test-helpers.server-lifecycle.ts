import { resetGatewaySuspendCoordinatorForLifecycleRestart } from "../infra/gateway-suspend-coordinator.js";
import {
  resetGatewayRestartStateForInProcessRestart,
  setGatewayRestartPolicy,
  setPreRestartDeferralCheck,
} from "../infra/restart.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { drainOpenClawAgentWriteQueuesForTest } from "../state/openclaw-agent-write-admission.test-support.js";

export async function resetGatewayLifecycleTestState(
  phase: "prepare" | "cleanup" | "runtime",
): Promise<void> {
  await drainOpenClawAgentWriteQueuesForTest();
  // Resume held scheduling and cancel pending restart work before clearing
  // admission. Live suite servers keep their policy and active-work binding.
  resetGatewaySuspendCoordinatorForLifecycleRestart();
  resetGatewayRestartStateForInProcessRestart();
  if (phase !== "runtime") {
    setGatewayRestartPolicy({ allowExternal: false });
    setPreRestartDeferralCheck(() => 0);
  }
  // A per-case reset around a live suite server is not a shutdown; aborting cleanup would
  // retire every idle session worker and cold-start them inside the next timed request.
  resetGatewayWorkAdmission({ retainShutdownCleanup: phase === "runtime" });
}
