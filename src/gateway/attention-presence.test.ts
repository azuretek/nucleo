import { describe, expect, it } from "vitest";
import {
  attentionInterruption,
  attentionSkipReason,
  attentionThread,
  type AttentionPageView,
} from "../shared/attention-rules.js";
import {
  ATTENTION_HOUSEKEEPING_CASES,
  ATTENTION_RULE_CASES,
  SESSION_A,
  SESSION_B,
} from "../shared/attention-rules.test-fixtures.js";
import {
  ATTENTION_PRESENCE_FRESH_MS,
  deviceAttention,
  recordAttentionPresence,
} from "./attention-presence.js";
import type { GatewayClient } from "./server-methods/client-types.js";

const NOW = 1_000_000;

/** A connection of `deviceId` whose page reported `view` at `atMs`; none for an older page. */
function connection(deviceId: string, view?: AttentionPageView, atMs = NOW): GatewayClient {
  const client = {
    connId: `conn-${deviceId}-${Math.random()}`,
    connect: { device: { id: deviceId } },
    lastInboundFrameAt: atMs,
  } as unknown as GatewayClient;
  if (view) {
    recordAttentionPresence(
      client,
      {
        visible: view.inFront,
        ...(view.sessionKey !== undefined ? { sessionKey: view.sessionKey } : {}),
        ...(view.atLatest !== undefined ? { atLatest: view.atLatest } : {}),
      },
      atMs,
    );
  }
  return client;
}

describe("attention presence, per session", () => {
  for (const rule of ATTENTION_RULE_CASES) {
    it(`rule ${rule.rule}: ${rule.name}`, () => {
      const clients = rule.view ? [connection("phone", rule.view)] : [];
      const outcome = deviceAttention(
        clients,
        "phone",
        rule.sessionKey ? { sessionKey: rule.sessionKey } : {},
        { nowMs: NOW },
      );
      expect(outcome).toBe(rule.outcome);
      expect(attentionSkipReason(outcome)).toBe(rule.skip);
    });
  }

  for (const housekeeping of ATTENTION_HOUSEKEEPING_CASES) {
    it(`rule 5: ${housekeeping.category} alerts are in their session's thread, ${housekeeping.interruption}`, () => {
      expect(attentionThread(housekeeping)).toBe(housekeeping.thread);
      expect(attentionInterruption(housekeeping.category)).toBe(housekeeping.interruption);
    });
  }

  it("lets the quietest connection of a device decide: someone looking on any page is looking", () => {
    const clients = [
      connection("phone", { inFront: false, sessionKey: SESSION_A }),
      connection("phone", { inFront: true, sessionKey: SESSION_B }),
      connection("phone", { inFront: true, sessionKey: SESSION_A, atLatest: true }),
    ];
    expect(deviceAttention(clients, "phone", { sessionKey: SESSION_A }, { nowMs: NOW })).toBe(
      "none",
    );
    expect(deviceAttention(clients, "phone", { sessionKey: SESSION_B }, { nowMs: NOW })).toBe(
      "none",
    );
    expect(deviceAttention(clients, "tablet", { sessionKey: SESSION_A }, { nowMs: NOW })).toBe(
      "system",
    );
  });

  it("stops counting a report once it is stale, because a suspended page cannot repeat it", () => {
    const clients = [
      connection("phone", { inFront: true, sessionKey: SESSION_A, atLatest: true }, NOW),
    ];
    const later = NOW + ATTENTION_PRESENCE_FRESH_MS + 1;
    expect(deviceAttention(clients, "phone", { sessionKey: SESSION_A }, { nowMs: later })).toBe(
      "system",
    );
  });

  it("keeps today's behaviour for a page that reports no session", () => {
    // In front without a session: no system notification, as a present device always was.
    const reported = [connection("phone", { inFront: true })];
    expect(deviceAttention(reported, "phone", { sessionKey: SESSION_A }, { nowMs: NOW })).toBe(
      "banner",
    );
    // An older page that never reports counts for a short grace after its last frame.
    const silent = [connection("phone")];
    expect(deviceAttention(silent, "phone", { sessionKey: SESSION_A }, { nowMs: NOW })).toBe(
      "banner",
    );
    // A transport that never used presence ignores both.
    for (const clients of [reported, silent]) {
      expect(
        deviceAttention(
          clients,
          "phone",
          { sessionKey: SESSION_A },
          { nowMs: NOW, sessionReportsOnly: true },
        ),
      ).toBe("system");
    }
  });
});
