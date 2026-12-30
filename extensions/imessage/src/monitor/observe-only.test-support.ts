import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { redactIdentifier } from "openclaw/plugin-sdk/logging-core";

export const OWNER = "+15550100001";
export const GUEST = "+15550100002";
export const UNBOUND = "+15550100003";
export const STRANGER = "+15550100004";

export type ObservedRow = {
  sender: string;
  text: string;
  service: string;
  fromMe?: boolean;
};

export const OBSERVE_ONLY_CASES: ReadonlyArray<{
  gate: string;
  row: ObservedRow;
  expected: Record<string, string>;
}> = [
  {
    gate: "bindings",
    row: { sender: GUEST, text: "robo what time is it", service: "iMessage" },
    expected: { decision: "agent", agentId: "guest-ann", event: "message" },
  },
  {
    gate: "addressing",
    row: { sender: GUEST, text: "dinner at 8?", service: "iMessage" },
    expected: { decision: "drop", reason: "not addressed" },
  },
  {
    gate: "inboundServices",
    row: { sender: GUEST, text: "robo are you there", service: "SMS" },
    expected: { decision: "drop", reason: "service not allowed" },
  },
  {
    gate: "allowlist",
    row: { sender: STRANGER, text: "hello?", service: "iMessage" },
    expected: { decision: "drop", reason: "dmPolicy blocked" },
  },
  {
    gate: "requireBinding",
    row: { sender: UNBOUND, text: "hello?", service: "iMessage" },
    expected: { decision: "drop", reason: "no binding" },
  },
  {
    gate: "selfChat",
    row: { sender: OWNER, text: "what is on today", service: "iMessage", fromMe: true },
    expected: { decision: "agent", agentId: "main", event: "message" },
  },
];

export function observeOnlyConfig(imessage: Record<string, unknown>): OpenClawConfig {
  return {
    agents: { entries: { main: {}, "guest-ann": {} } },
    bindings: [
      {
        agentId: "guest-ann",
        match: { channel: "imessage", accountId: "default", peer: { kind: "direct", id: GUEST } },
        addressing: { mode: "triggers", triggers: ["^\\s*robo\\b"] },
      },
    ],
    channels: {
      imessage: {
        observeOnly: true,
        dmPolicy: "allowlist",
        allowFrom: [OWNER, GUEST, UNBOUND],
        inboundServices: ["iMessage"],
        selfChat: { agentId: "main" },
        requireBinding: true,
        ...imessage,
      },
    },
  } as OpenClawConfig;
}

const OBSERVE_PREFIX = "imessage: observe-only ";

export function observedDecisions(lines: unknown[]): Array<Record<string, string>> {
  return lines
    .filter((line): line is string => typeof line === "string" && line.startsWith(OBSERVE_PREFIX))
    .map((line) => JSON.parse(line.slice(OBSERVE_PREFIX.length)) as Record<string, string>);
}

export function expectedObservations() {
  return OBSERVE_ONLY_CASES.map(({ row, expected }) =>
    Object.assign({ account: "default" }, expected, {
      service: row.service,
      sender: redactIdentifier(row.sender),
      chat: "direct",
    }),
  );
}

export function bySender(a: Record<string, string>, b: Record<string, string>): number {
  const key = (o: Record<string, string>) => `${o.sender}|${o.reason ?? o.agentId}`;
  return key(a).localeCompare(key(b));
}
