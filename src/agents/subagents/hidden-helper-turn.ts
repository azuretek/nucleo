import type { InputProvenance } from "../../sessions/input-provenance.js";
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";

const PRIVATE_HELPER_COORDINATION_SOURCES: Readonly<
  Partial<Record<InputProvenance["kind"], ReadonlySet<string>>>
> = {
  inter_session: new Set(["sessions_send", "subagent_announce", "subagent_settle"]),
  internal_system: new Set(["exec"]),
};

/**
 * A turn in a helper an agent spawned that only coordinates with other agents, such as the parent
 * continuing it with sessions_send or the helper waking when its own helpers settle. Its answer
 * goes back to the agent, so it is no person's reply. The session's spawn lineage says it is a
 * helper, and the turn's input provenance names a coordination source.
 */
export function isAgentDrivenHelperTurn(params: {
  sessionKey: string | undefined;
  entry: { spawnedBy?: string } | undefined;
  inputProvenance: InputProvenance | undefined;
}): boolean {
  const provenance = params.inputProvenance;
  const sourceTool = provenance?.sourceTool;
  return (
    Boolean(params.entry?.spawnedBy) &&
    isSubagentSessionKey(params.sessionKey) &&
    provenance !== undefined &&
    sourceTool !== undefined &&
    PRIVATE_HELPER_COORDINATION_SOURCES[provenance.kind]?.has(sourceTool) === true
  );
}
