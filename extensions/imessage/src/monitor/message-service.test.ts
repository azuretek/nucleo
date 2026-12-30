import { beforeEach, describe, expect, it } from "vitest";
import { installIMessageStateRuntimeForTest } from "../test-support/runtime.js";
import { createInboundDecisionParams } from "./inbound-decision.test-support.js";
import { resolveIMessageInboundDecision } from "./inbound-processing.js";
import { normalizeIMessageInboundService } from "./message-service.js";
import { parseIMessageNotification } from "./parse-notification.js";

beforeEach(() => {
  installIMessageStateRuntimeForTest();
});

describe("per-message service", () => {
  it.each([
    ["iMessage", "iMessage"],
    ["imessage", "iMessage"],
    ["SMS", "SMS"],
    ["rcs", "RCS"],
    [" RCS ", "RCS"],
    ["SatelliteSMS", "SatelliteSMS"],
  ])("reads the message's own service %j as %j", (raw, expected) => {
    expect(normalizeIMessageInboundService(raw)).toBe(expected);
  });

  it("leaves the service unset when imsg reports none", () => {
    expect(normalizeIMessageInboundService(undefined)).toBeUndefined();
    expect(normalizeIMessageInboundService("  ")).toBeUndefined();
  });

  it("reads a malformed service as none, and still parses the row as upstream does", () => {
    expect(normalizeIMessageInboundService(7)).toBeUndefined();
    expect(parseIMessageNotification({ message: { service: 7 } })).not.toBeNull();
  });

  it("carries the normalized service on a dispatch decision", async () => {
    const decision = await resolveIMessageInboundDecision(
      createInboundDecisionParams({ message: { service: "sms" } }),
    );
    expect(decision).toMatchObject({ kind: "dispatch", service: "SMS" });
  });
});
