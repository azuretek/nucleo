import { beforeEach, describe, expect, it } from "vitest";
import { installIMessageStateRuntimeForTest } from "../test-support/runtime.js";
import { createInboundDecisionParams } from "./inbound-decision.test-support.js";
import { resolveIMessageInboundDecision } from "./inbound-processing.js";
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
    expect(parseIMessageNotification({ message: { service: raw } })?.service).toBe(expected);
  });

  it("leaves the service unset when imsg reports none", () => {
    expect(parseIMessageNotification({ message: { text: "hi" } })?.service).toBeUndefined();
    expect(parseIMessageNotification({ message: { service: "  " } })?.service).toBeUndefined();
  });

  it("rejects a malformed service", () => {
    expect(parseIMessageNotification({ message: { service: 7 } })).toBeNull();
  });

  it("carries the service on a dispatch decision", async () => {
    const decision = await resolveIMessageInboundDecision(
      createInboundDecisionParams({ message: { service: "SMS" } }),
    );
    expect(decision).toMatchObject({ kind: "dispatch", service: "SMS" });
  });
});
