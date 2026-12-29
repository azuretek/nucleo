const KNOWN_IMESSAGE_INBOUND_SERVICES = new Map([
  ["imessage", "iMessage"],
  ["sms", "SMS"],
  ["rcs", "RCS"],
]);

export function normalizeIMessageInboundService(
  value: string | null | undefined,
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  return KNOWN_IMESSAGE_INBOUND_SERVICES.get(trimmed.toLowerCase()) ?? trimmed;
}

export const IMESSAGE_INBOUND_SERVICES = ["iMessage", "SMS", "RCS"] as const;
export const DEFAULT_IMESSAGE_SELF_CHAT_SERVICES: readonly string[] = ["iMessage"];

export function isIMessageInboundServiceAllowed(
  allowed: readonly string[] | undefined,
  service: string | null | undefined,
): boolean {
  if (!allowed) {
    return true;
  }
  return typeof service === "string" && allowed.includes(service);
}
