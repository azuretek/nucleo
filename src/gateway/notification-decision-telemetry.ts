// Attention notification decisions as diagnostics: one event per device or subscription, which
// the diagnostics exporters turn into a trace span, a decision counter and a send latency
// histogram. The decision's log line is the transport's own, at info, so the default warn
// stream stays quiet; this is how the same decisions are traced and measured.
import {
  emitTrustedDiagnosticEvent,
  type DiagnosticNotificationPushTransport,
} from "../infra/diagnostic-events.js";

export type NotificationDecisionOutcome = "sent" | "skipped" | "failed";

/** Emits one decision. Carries no id, token, key, copy or session key, by construction. */
export function recordNotificationDecision(params: {
  transport: DiagnosticNotificationPushTransport;
  category: string;
  outcome: NotificationDecisionOutcome;
  reason?: string;
  /** When the delivery that reached this decision started (Date.now()). */
  startedAtMs: number;
  sendDurationMs?: number;
}): void {
  emitTrustedDiagnosticEvent({
    type: "notification.push.decision",
    transport: params.transport,
    category: params.category,
    outcome: params.outcome,
    ...(params.reason ? { reason: params.reason } : {}),
    durationMs: Math.max(0, Date.now() - params.startedAtMs),
    ...(params.sendDurationMs !== undefined
      ? { sendDurationMs: Math.max(0, params.sendDurationMs) }
      : {}),
  });
}
