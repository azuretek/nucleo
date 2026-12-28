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
