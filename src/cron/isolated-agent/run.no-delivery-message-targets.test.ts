import { beforeEach, describe, expect, it } from "vitest";
import { resolveMessageActionTurnAuthorization } from "../../gateway/message-action-turn-capability.js";
import { mockCall } from "../../test-utils/mock-call-assertions.js";
import { makeIsolatedAgentParamsFixture } from "./job-fixtures.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./run.suite-helpers.js";
import * as h from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await h.loadRunCronIsolatedAgentTurn();
const usage = { input: 10, output: 20 };
const staleRoute = { channel: "messagechat", to: "user:123" };

function makeJob(delivery: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    id: "no-delivery-targets",
    name: "No Delivery Targets",
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    payload: { kind: "agentTurn", message: "write the report" },
    delivery,
    state: {},
    ...overrides,
  } as never;
}

function makeParams(job: ReturnType<typeof makeJob>) {
  return makeIsolatedAgentParamsFixture({
    deliveryAttemptFence: { beforeAttempt: async () => {}, assertCurrent: () => {} },
    job,
    message: "write the report",
    sessionKey: "cron:no-delivery-targets",
  });
}

async function runOk(params: ReturnType<typeof makeParams>) {
  const result = await runCronIsolatedAgentTurn(params);
  expect(result.status, result.error).toBe("ok");
  return result;
}

function embeddedParams(): Record<string, unknown> {
  return mockCall(h.runEmbeddedAgentMock)[0] as Record<string, unknown>;
}

function finalizedPrompt(messageToolAvailable: boolean): string {
  const params = embeddedParams();
  const finalize = params.finalizePromptForResolvedTools as (input: {
    prompt: string;
    messageToolAvailable: boolean;
  }) => string;
  return finalize({ prompt: params.prompt as string, messageToolAvailable });
}

// The grant is revoked when the run settles, so read it while the run is live.
function captureGrantDuringRun() {
  const captured: { authorization?: ReturnType<typeof resolveMessageActionTurnAuthorization> } = {};
  h.runEmbeddedAgentMock.mockImplementation(async (runParams: Record<string, unknown>) => {
    captured.authorization = resolveMessageActionTurnAuthorization({
      token: runParams.messageActionTurnCapability as string,
      agentId: runParams.agentId as string,
      runId: runParams.runId as string,
      sessionKey: runParams.sessionKey as string,
      sessionId: runParams.sessionId as string | undefined,
    });
    return { payloads: [{ text: "report" }], meta: { agentMeta: { usage } } };
  });
  return captured;
}

function mockNoDelivery(route: Record<string, unknown> = staleRoute) {
  h.resolveCronDeliveryPlanMock.mockReturnValue({ requested: false, mode: "none", ...route });
}

describe("scheduled run without delivery", () => {
  setupRunCronIsolatedAgentTurnSuite();
  beforeEach(() => {
    h.mockRunCronFallbackPassthrough();
    h.resolveDeliveryTargetMock.mockResolvedValue({
      ok: true,
      ...staleRoute,
      accountId: undefined,
      threadId: undefined,
      mode: "explicit",
    });
  });

  it("tells a notifying detached run that its reply is the result, not a message to send", async () => {
    mockNoDelivery();
    await runOk(
      makeParams(
        makeJob(
          { mode: "none", ...staleRoute },
          { notifyOnResult: true, resultConversation: true },
        ),
      ),
    );
    const prompt = finalizedPrompt(true);
    expect(prompt).toContain(
      "Your final reply is this automation's result: it opens as its own conversation and notifies the owner. End the run with the report as your reply; do not send it with the message tool.",
    );
    expect(prompt).not.toContain("Your final reply is not sent to anyone.");
    expect(prompt).not.toContain("Use the message tool to reach a person.");
  });

  it("names only the result surface the job has", async () => {
    mockNoDelivery();
    await runOk(makeParams(makeJob({ mode: "none", ...staleRoute }, { notifyOnResult: true })));
    expect(finalizedPrompt(true)).toContain(
      "Your final reply is this automation's result: it notifies the owner.",
    );
  });

  it("never sends a silent run to the message tool when it lists no destination", async () => {
    mockNoDelivery();
    await runOk(makeParams(makeJob({ mode: "none", ...staleRoute })));
    const prompt = finalizedPrompt(true);
    expect(prompt).toContain("Your final reply is not sent to anyone.");
    expect(prompt).not.toContain("Use the message tool");
  });

  it("points a silent run with listed destinations at them only", async () => {
    mockNoDelivery();
    const allowMessageTargets = [{ channel: "messagechat", to: "user:123" }];
    await runOk(makeParams(makeJob({ mode: "none", ...staleRoute, allowMessageTargets })));
    expect(finalizedPrompt(true)).toContain(
      "Your final reply is not sent to anyone. Use the message tool only to reach a destination this automation allows.",
    );
  });

  it("gives the message tool no implicit destination from the job's stale delivery fields", async () => {
    mockNoDelivery();
    await runOk(makeParams(makeJob({ mode: "none", ...staleRoute })));
    const params = embeddedParams();
    expect(params.messageChannel).toBeUndefined();
    expect(params.messageTo).toBeUndefined();
    expect(params.messageThreadId).toBeUndefined();
    expect(params.currentChannelId).toBeUndefined();
  });

  it("carries the job's listed destinations, and only them, in the run's message grant", async () => {
    mockNoDelivery();
    const captured = captureGrantDuringRun();
    const allowMessageTargets = [{ channel: "messagechat", to: "user:456", accountId: "bot-a" }];
    await runOk(makeParams(makeJob({ mode: "none", ...staleRoute, allowMessageTargets })));
    expect(captured.authorization?.scheduledDestinations).toEqual({
      allow: allowMessageTargets,
    });
  });

  it("restricts a run with no listed destinations to none", async () => {
    mockNoDelivery();
    const captured = captureGrantDuringRun();
    await runOk(makeParams(makeJob({ mode: "none", ...staleRoute })));
    expect(captured.authorization?.scheduledDestinations).toEqual({ allow: [] });
  });

  it("keeps announce runs unrestricted and routed to their delivery target", async () => {
    h.resolveCronDeliveryPlanMock.mockReturnValue({
      requested: true,
      mode: "announce",
      ...staleRoute,
    });
    const captured = captureGrantDuringRun();
    await runOk(makeParams(makeJob({ mode: "announce", ...staleRoute })));
    const params = embeddedParams();
    expect(params.messageChannel).toBe("messagechat");
    expect(params.messageTo).toBe("user:123");
    expect(captured.authorization).toBeDefined();
    expect(captured.authorization?.scheduledDestinations).toBeUndefined();
  });
});
