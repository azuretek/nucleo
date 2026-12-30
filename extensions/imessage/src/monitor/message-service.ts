const KNOWN_IMESSAGE_INBOUND_SERVICES = new Map([
  ["imessage", "iMessage"],
  ["sms", "SMS"],
  ["rcs", "RCS"],
]);

export function normalizeIMessageInboundService(value: unknown): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : undefined;
  if (!trimmed) {
    return undefined;
  }
  return KNOWN_IMESSAGE_INBOUND_SERVICES.get(trimmed.toLowerCase()) ?? trimmed;
}

export const IMESSAGE_INBOUND_SERVICES = ["iMessage", "SMS", "RCS"] as const;
export const DEFAULT_IMESSAGE_SELF_CHAT_SERVICES: readonly string[] = ["iMessage"];

export function isIMessageInboundServiceAllowed(
  allowed: readonly string[] | undefined,
  service: unknown,
): boolean {
  if (!allowed) {
    return true;
  }
  const normalized = normalizeIMessageInboundService(service);
  return normalized !== undefined && allowed.includes(normalized);
}
