// @vitest-environment node
import { describe, expect, it } from "vitest";
import { validateCronAddParams } from "../../../../packages/gateway-protocol/src/index.js";
import { normalizeCronAddRequest } from "../../../../src/gateway/server-methods/cron-input-validation.js";
import { buildCronJobRequest } from "./index.ts";
import {
  buildSetupForm,
  GUIDED_SETUP_PATTERNS,
  SETUP_ALWAYS_CONTRACT,
  SETUP_ITEMS_CONTRACT,
  SETUP_PATTERN_LABEL,
  SETUP_QUIET_CONTRACT,
  setupLabels,
  startSetupAnswers,
  type GuidedSetupPattern,
  type SetupAnswers,
} from "./setup-patterns.ts";

const NOW = new Date("2027-03-10T12:00:00Z");
const ZONE = "America/New_York";
const NO_SOURCE = { cronEditingJob: null, cronCloningJob: null };

/** The cron.add request the guide sends for a pattern, as it crosses the wire. */
function createRequest(pattern: GuidedSetupPattern, change: Partial<SetupAnswers> = {}) {
  const answers: SetupAnswers = {
    ...startSetupAnswers(pattern, NOW),
    title: "Example title",
    instruction: "Check the example status page",
    ...change,
  };
  const request = {
    ...buildCronJobRequest(NO_SOURCE, buildSetupForm(answers, ZONE)),
    labels: setupLabels(pattern),
  };
  // The wire drops undefined fields, as the Gateway receives them.
  const wire = JSON.stringify(request);
  return JSON.parse(wire) as Record<string, unknown>;
}

/** What the Gateway's cron.add handler checks before it saves anything. */
function accepted(request: Record<string, unknown>) {
  const { candidate } = normalizeCronAddRequest({ name: "Named by the test", ...request });
  const ok = validateCronAddParams(candidate);
  return { ok, errors: validateCronAddParams.errors };
}

describe("setup guide pattern defaults", () => {
  it("makes a watcher quiet on no change, notified, a conversation, and alerted after 2 failures", () => {
    const request = createRequest("watch");
    expect(request).toMatchObject({
      description: "Example title",
      enabled: true,
      sessionTarget: "isolated",
      wakeMode: "now",
      notifyOnResult: true,
      resultConversation: true,
      delivery: { mode: "none" },
      failureAlert: { after: 2, notificationsOnly: true },
      schedule: { kind: "every", everyMs: 3_600_000 },
      labels: { [SETUP_PATTERN_LABEL]: "watch" },
      payload: {
        kind: "agentTurn",
        message: `Check the example status page\n\n${SETUP_QUIET_CONTRACT}\n\n${SETUP_ITEMS_CONTRACT}`,
      },
    });
    expect(request.failureAlert).not.toHaveProperty("cooldownMs");
  });

  it("makes a daily brief always reply, notified, a conversation, and alerted after 1 failure", () => {
    expect(createRequest("brief")).toMatchObject({
      notifyOnResult: true,
      resultConversation: true,
      failureAlert: { after: 1, notificationsOnly: true },
      schedule: { kind: "cron", expr: "0 7 * * *", tz: ZONE, staggerMs: 0 },
      payload: {
        message: `Check the example status page\n\n${SETUP_ALWAYS_CONTRACT}\n\n${SETUP_ITEMS_CONTRACT}`,
      },
    });
  });

  it("makes a reminder a notified one-time conversation that keeps the inherited failure alerts", () => {
    const request = createRequest("reminder");
    expect(request).toMatchObject({
      notifyOnResult: true,
      resultConversation: true,
      deleteAfterRun: true,
      schedule: { kind: "at", at: "2027-03-11T14:00:00.000Z" },
    });
    expect(request).not.toHaveProperty("failureAlert");
  });

  it("makes a report a notified weekly conversation that keeps the inherited failure alerts", () => {
    const request = createRequest("report");
    expect(request).toMatchObject({
      notifyOnResult: true,
      resultConversation: true,
      schedule: { kind: "cron", expr: "0 9 * * 1", tz: ZONE, staggerMs: 0 },
    });
    expect(request).not.toHaveProperty("failureAlert");
  });

  it("asks for item links only when each result opens as a conversation", () => {
    const message = (request: Record<string, unknown>) =>
      (request.payload as { message: string }).message;
    expect(message(createRequest("reminder"))).not.toContain(SETUP_ITEMS_CONTRACT);
    expect(message(createRequest("report"))).toContain(SETUP_ITEMS_CONTRACT);
    const base = startSetupAnswers("watch", NOW).hearing;
    const withoutConversation = createRequest("watch", {
      hearing: { ...base, conversation: false, items: true },
    });
    expect(message(withoutConversation)).not.toContain(SETUP_ITEMS_CONTRACT);
    expect(withoutConversation).not.toHaveProperty("resultConversation");
    expect(message(createRequest("watch", { hearing: { ...base, items: false } }))).toBe(
      `Check the example status page\n\n${SETUP_QUIET_CONTRACT}`,
    );
  });

  it("turns failure alerts off, or sets a cooldown, from the hearing choices", () => {
    const base = startSetupAnswers("watch", NOW).hearing;
    expect(
      createRequest("watch", { hearing: { ...base, failuresAfter: "off" } }).failureAlert,
    ).toBe(false);
    expect(
      createRequest("watch", { hearing: { ...base, failuresAfter: 3, failureCooldownMinutes: 60 } })
        .failureAlert,
    ).toEqual({ after: 3, cooldownMs: 3_600_000, notificationsOnly: true });
    expect(
      createRequest("brief", { hearing: { ...base, notify: false, conversation: false } }),
    ).not.toHaveProperty("notifyOnResult");
  });

  it.each(GUIDED_SETUP_PATTERNS)("writes only fields cron.add accepts for %s", (pattern) => {
    const request = createRequest(pattern);
    expect(accepted(request)).toEqual({ ok: true, errors: null });
    // The check bites: a field the protocol does not define is refused.
    expect(accepted({ ...request, quietWhenUnchanged: true }).ok).toBe(false);
    expect(Object.keys(request).toSorted()).toEqual(
      [
        "delivery",
        "description",
        "enabled",
        "labels",
        "notifyOnResult",
        "payload",
        "resultConversation",
        "schedule",
        "sessionTarget",
        "wakeMode",
        ...(pattern === "reminder" ? ["deleteAfterRun"] : []),
        ...(pattern === "watch" || pattern === "brief" ? ["failureAlert"] : []),
      ].toSorted(),
    );
  });
});
