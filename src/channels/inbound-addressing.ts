import type { AgentRouteBindingAddressing } from "../config/types.agents.js";
import { compileConfigRegexes } from "../security/config-regex.js";

export type InboundAddressingDecision = {
  addressed: boolean;
  body: string;
};

const LEADING_TRIGGER_SEPARATORS = /^[\s,:;.!?-]+/;

export function resolveInboundAddressing(params: {
  policy?: AgentRouteBindingAddressing;
  body: string;
  wasMentioned: boolean;
  mentionRegexes: readonly RegExp[];
}): InboundAddressingDecision {
  const { policy, body } = params;
  if (!policy || policy.mode === "always") {
    return { addressed: true, body };
  }
  if (policy.mode === "mention") {
    return {
      addressed: params.wasMentioned || params.mentionRegexes.some((regex) => regex.test(body)),
      body,
    };
  }
  const triggers = policy.triggers
    ? compileConfigRegexes(policy.triggers, "i").regexes
    : params.mentionRegexes;
  for (const trigger of triggers) {
    const match = trigger.exec(body);
    if (!match) {
      continue;
    }
    if (policy.stripTrigger === false || match.index !== 0) {
      return { addressed: true, body };
    }
    const rest = body.slice(match[0].length).replace(LEADING_TRIGGER_SEPARATORS, "");
    return { addressed: true, body: rest || body };
  }
  return { addressed: false, body };
}
