// Whether the person is looking at a device right now, and at what: the one notion of presence every
// attention transport uses. An open connection is no evidence of it. iOS suspends a backgrounded app's
// web view without closing its socket (the socket lives in the web view's network process, which can
// even answer pings), so the Gateway keeps such a connection for minutes. Only the page itself can say
// it is seen: it reports on its connection whether it is in front, which session it shows and whether
// that session's latest message is in view, and repeats a report while it stays in front
// (ATTENTION_PRESENCE_HEARTBEAT_MS in the Control UI). A suspended page cannot repeat anything, so its
// last report goes stale and stops counting. What a report means for an alert is decided by the
// shared rules in src/shared/attention-rules.ts.
import {
  decideAttention,
  quietestAttention,
  type AttentionItem,
  type AttentionOutcome,
} from "../shared/attention-rules.js";
import type { GatewayClient } from "./server-methods/client-types.js";

/**
 * How long a visible report counts, and how long a client that never reports counts after its
 * last frame. Short on purpose: a phone locked right after a report gets its alert this soon.
 */
export const ATTENTION_PRESENCE_FRESH_MS = 25_000;

const visibleSince = new WeakMap<object, number>();

/**
 * A page's own report on one connection: whether it is in front, and when it said so. A page that
 * reports a session also says which one it shows (null for none) and whether its latest message is
 * in view; an older page reports neither.
 */
export type AttentionPresenceReport = {
  visible: boolean;
  atMs: number;
  sessionKey?: string | null;
  atLatest?: boolean;
};

type PresenceClient = Pick<
  GatewayClient,
  "connId" | "invalidated" | "connect" | "attentionPresence" | "lastInboundFrameAt"
>;

/** Records a page's report on its own connection; the latest report replaces any earlier one. */
export function recordAttentionPresence(
  client: Pick<GatewayClient, "attentionPresence">,
  report: { visible: boolean; sessionKey?: string | null; atLatest?: boolean },
  nowMs = Date.now(),
): void {
  const previous = client.attentionPresence;
  if (!report.visible) {
    visibleSince.delete(client);
  } else if (
    !previous?.visible ||
    nowMs - previous.atMs > ATTENTION_PRESENCE_FRESH_MS ||
    !visibleSince.has(client)
  ) {
    visibleSince.set(client, nowMs);
  }
  client.attentionPresence = {
    visible: report.visible,
    atMs: nowMs,
    ...(report.sessionKey !== undefined ? { sessionKey: report.sessionKey } : {}),
    ...(report.atLatest !== undefined ? { atLatest: report.atLatest } : {}),
  };
}

export function attentionVisibleSinceMs(client: object): number | undefined {
  return visibleSince.get(client);
}

/**
 * True while this connection shows its page to someone: its last report said visible and is
 * fresh. A connection that never reported, from an older client, counts only for a short grace
 * after its last frame, never for as long as its socket stays open.
 */
export function isConnectionPresent(client: PresenceClient, nowMs = Date.now()): boolean {
  if (!client.connId || client.invalidated) {
    return false;
  }
  const report = client.attentionPresence;
  if (report) {
    return report.visible && nowMs - report.atMs <= ATTENTION_PRESENCE_FRESH_MS;
  }
  const lastFrame = client.lastInboundFrameAt;
  return lastFrame !== undefined && nowMs - lastFrame <= ATTENTION_PRESENCE_FRESH_MS;
}

/** True when this connection's page reports which session it shows, as current pages do. */
export function reportsAttentionSession(client: Pick<GatewayClient, "attentionPresence">): boolean {
  return client.attentionPresence?.sessionKey !== undefined;
}

/** How this connection's page would show an alert about `item`, by the shared rules. */
export function connectionAttention(
  client: PresenceClient,
  item: AttentionItem,
  nowMs = Date.now(),
): AttentionOutcome {
  const report = client.attentionPresence;
  return decideAttention(
    {
      inFront: isConnectionPresent(client, nowMs),
      ...(report?.sessionKey !== undefined ? { sessionKey: report.sessionKey } : {}),
      ...(report?.atLatest !== undefined ? { atLatest: report.atLatest } : {}),
    },
    item,
  );
}

/**
 * How a paired device shows an alert about `item`: the quietest of its connections, since
 * someone looking at any one of them is looking. With `sessionReportsOnly`, only connections that
 * report a session count, so a transport that never used presence keeps its behaviour for
 * clients that do not report one.
 */
export function deviceAttention(
  clients: Iterable<PresenceClient>,
  deviceId: string,
  item: AttentionItem,
  options: { nowMs?: number; sessionReportsOnly?: boolean } = {},
): AttentionOutcome {
  const nowMs = options.nowMs ?? Date.now();
  const outcomes: AttentionOutcome[] = [];
  for (const client of clients) {
    if (client.connect.device?.id !== deviceId) {
      continue;
    }
    if (options.sessionReportsOnly && !reportsAttentionSession(client)) {
      continue;
    }
    outcomes.push(connectionAttention(client, item, nowMs));
  }
  return quietestAttention(outcomes);
}
