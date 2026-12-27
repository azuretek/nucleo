import { parseAgentSessionKey } from "./session-key-utils.js";

const AUTOMATION_RESULT_SESSION_REST_PREFIX = "dashboard:automation-result-";

export const AUTOMATION_RESULT_SESSION_KEY_LIKE = `%:${AUTOMATION_RESULT_SESSION_REST_PREFIX}%`;

export function buildAutomationResultSessionKey(agentId: string, id: string): string {
  return `agent:${agentId}:${AUTOMATION_RESULT_SESSION_REST_PREFIX}${id}`;
}

export function isAutomationResultSessionKey(key: string): boolean {
  return parseAgentSessionKey(key)?.rest.startsWith(AUTOMATION_RESULT_SESSION_REST_PREFIX) === true;
}
