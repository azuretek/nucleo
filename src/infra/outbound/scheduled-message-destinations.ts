/** Destination limits for a scheduled run that has no delivery of its own. */
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveChannelMessageActionFacts } from "../../channels/plugins/message-action-names.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel-constants.js";
import { normalizeMessageChannel } from "../../utils/message-channel-core.js";

/** One external chat destination a scheduled run without delivery may still message. */
export type ScheduledMessageDestination = {
  channel: string;
  to: string;
  accountId?: string;
};

/** Host-only limit: every write of a restricted run must name a listed destination. */
export type ScheduledMessageDestinationRestriction = {
  readonly allow: readonly Readonly<ScheduledMessageDestination>[];
};

const DESTINATION_PARAM_KEYS = ["target", "to", "channelId"] as const;

/** Builds the frozen restriction a run without delivery carries in its message grant. */
export function createScheduledMessageDestinationRestriction(
  allow: readonly ScheduledMessageDestination[] | undefined,
): ScheduledMessageDestinationRestriction {
  return Object.freeze({
    allow: Object.freeze(
      (allow ?? []).map((entry) => {
        const destination: ScheduledMessageDestination = { channel: entry.channel, to: entry.to };
        if (entry.accountId) {
          destination.accountId = entry.accountId;
        }
        return Object.freeze(destination);
      }),
    ),
  });
}

function readDestinationValue(value: unknown): string | undefined {
  return typeof value === "string" || typeof value === "number"
    ? normalizeOptionalString(String(value))
    : undefined;
}

// Undefined means a destination was given in a shape that cannot be verified.
function readDestinations(params: Record<string, unknown>): string[] | undefined {
  const destinations: string[] = [];
  for (const key of DESTINATION_PARAM_KEYS) {
    if (params[key] == null) {
      continue;
    }
    const destination = readDestinationValue(params[key]);
    if (!destination) {
      return undefined;
    }
    destinations.push(destination);
  }
  if (params.targets != null) {
    if (!Array.isArray(params.targets)) {
      return undefined;
    }
    for (const value of params.targets) {
      const destination = readDestinationValue(value);
      if (!destination) {
        return undefined;
      }
      destinations.push(destination);
    }
  }
  return destinations;
}

function stripChannelPrefix(value: string, channel: string): string {
  const prefix = `${channel}:`;
  return value.toLowerCase().startsWith(prefix) ? value.slice(prefix.length).trim() : value;
}

function isListedDestination(
  entry: Readonly<ScheduledMessageDestination>,
  channel: string,
  destination: string,
  accountId: string | undefined,
): boolean {
  return (
    normalizeMessageChannel(entry.channel) === channel &&
    stripChannelPrefix(entry.to.trim(), channel) === stripChannelPrefix(destination, channel) &&
    (!entry.accountId || entry.accountId === accountId)
  );
}

/**
 * Returns the refusal for a message action a restricted run may not take, before any
 * transport runs. Reads and the run's own internal surface stay available; every other
 * action must name an explicit channel and only listed destinations.
 */
export function resolveScheduledMessageDestinationRefusal(input: {
  restriction: ScheduledMessageDestinationRestriction | undefined;
  action: string;
  channel: unknown;
  params: Record<string, unknown>;
  accountId?: string | null;
}): string | undefined {
  const { restriction } = input;
  if (!restriction || resolveChannelMessageActionFacts(input.action)?.readOnly === true) {
    return undefined;
  }
  const channel = normalizeMessageChannel(
    typeof input.channel === "string" ? input.channel : undefined,
  );
  if (channel === INTERNAL_MESSAGE_CHANNEL) {
    return undefined;
  }
  const destinations = readDestinations(input.params);
  const accountId = normalizeOptionalString(input.accountId ?? undefined);
  if (
    channel &&
    destinations &&
    destinations.length > 0 &&
    destinations.every((destination) =>
      restriction.allow.some((entry) =>
        isListedDestination(entry, channel, destination, accountId),
      ),
    )
  ) {
    return undefined;
  }
  const named =
    channel && destinations && destinations.length > 0
      ? `${channel} ${destinations.join(", ")}`
      : channel
        ? `${channel} without a named destination`
        : "a destination without a named channel";
  return (
    `This scheduled run may not message ${named}. The automation has no delivery, and that ` +
    "destination is not on its delivery.allowMessageTargets list. Do not retry with another " +
    "destination: end the run with your reply, which becomes the result."
  );
}

/** Throws the refusal from {@link resolveScheduledMessageDestinationRefusal}, if any. */
export function assertScheduledMessageDestinationAllowed(
  input: Parameters<typeof resolveScheduledMessageDestinationRefusal>[0],
): void {
  const refusal = resolveScheduledMessageDestinationRefusal(input);
  if (refusal) {
    throw new Error(refusal);
  }
}
