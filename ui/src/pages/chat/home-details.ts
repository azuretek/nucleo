import { isUiGlobalSessionKey, parseAgentSessionKey } from "../../lib/sessions/session-key.ts";

export function isHomeConversation(sessionKey: string, mainKey: string): boolean {
  if (isUiGlobalSessionKey(sessionKey)) {
    return true;
  }
  const rest = parseAgentSessionKey(sessionKey)?.rest;
  return rest !== undefined && rest.toLowerCase() === mainKey.toLowerCase();
}
