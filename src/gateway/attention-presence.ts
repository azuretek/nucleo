// Whether the person is looking at a device right now: the one notion of presence every attention
// transport uses. An open connection is no evidence of it. iOS suspends a backgrounded app's web view
// without closing its socket (the socket lives in the web view's network process, which can even
// answer pings), so the Gateway keeps such a connection for minutes. Only the page itself can say it
// is seen: it reports its document's visibility on its connection, and repeats a visible report while
// it stays visible (ATTENTION_PRESENCE_HEARTBEAT_MS in the Control UI). A suspended page cannot repeat
// anything, so its last visible report goes stale and stops counting.
import type { GatewayClient } from "./server-methods/client-types.js";

/**
 * How long a visible report counts, and how long a client that never reports counts after its
 * last frame. Short on purpose: a phone locked right after a report gets its alert this soon.
 */
export const ATTENTION_PRESENCE_FRESH_MS = 25_000;

/** A page's own report on one connection: whether its document is visible, and when it said so. */
export type AttentionPresenceReport = { visible: boolean; atMs: number };

type PresenceClient = Pick<
  GatewayClient,
  "connId" | "invalidated" | "connect" | "attentionPresence" | "lastInboundFrameAt"
>;

/** Records a page's report on its own connection; the latest report replaces any earlier one. */
export function recordAttentionPresence(
  client: Pick<GatewayClient, "attentionPresence">,
  visible: boolean,
  nowMs = Date.now(),
): void {
  client.attentionPresence = { visible, atMs: nowMs };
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

/** True while at least one connection of this paired device is present. */
export function isDevicePresent(
  clients: Iterable<PresenceClient>,
  deviceId: string,
  nowMs = Date.now(),
): boolean {
  for (const client of clients) {
    if (client.connect.device?.id === deviceId && isConnectionPresent(client, nowMs)) {
      return true;
    }
  }
  return false;
}
