import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import * as commandSecretGateway from "../../cli/command-secret-gateway.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../../gateway/message-action-turn-capability.js";
import type { MessageActionResult } from "../../infra/outbound/message-action-contracts.js";
import * as messageActionRunner from "../../infra/outbound/message-action-runner.js";
import {
  createScheduledMessageDestinationRestriction,
  type ScheduledMessageDestination,
} from "../../infra/outbound/scheduled-message-destinations.js";
import { createMessageTool } from "./message-tool-execution.js";
import { stubMessageSecrets } from "./message-tool-execution.test-support.js";

const EMPTY_CATALOG = { version: 0, channels: [], getChannel: () => undefined } as const;
const identity = {
  agentId: "main",
  runId: "no-delivery-run",
  sessionKey: "agent:main:cron:no-delivery:run:no-delivery-run",
};
const cfg: OpenClawConfig = { channels: { telegram: { botToken: "synthetic-token" } } };
const sent: MessageActionResult = {
  kind: "send",
  action: "send",
  channel: "telegram",
  to: "123",
  handledBy: "plugin",
  payload: {},
  dryRun: false,
};
const refusal = "This scheduled run may not message";

let token: string | undefined;

function toolFor(allow: ScheduledMessageDestination[] | undefined) {
  token = mintMessageActionTurnCapability({
    ...identity,
    ...(allow
      ? { scheduledDestinations: createScheduledMessageDestinationRestriction(allow) }
      : {}),
  });
  return createMessageTool({
    config: cfg,
    agentId: identity.agentId,
    runId: identity.runId,
    agentSessionKey: identity.sessionKey,
    messageActionTurnCapability: token,
    preparedMessageToolCatalog: EMPTY_CATALOG,
  });
}

describe("message tool in a scheduled run without delivery", () => {
  let runMessageAction: MockInstance<typeof messageActionRunner.runMessageAction>;
  beforeEach(() => {
    stubMessageSecrets();
    setRuntimeConfigSnapshot(cfg);
    runMessageAction = vi.spyOn(messageActionRunner, "runMessageAction").mockResolvedValue(sent);
  });
  afterEach(() => {
    revokeMessageActionTurnCapability(token);
    token = undefined;
    vi.restoreAllMocks();
    clearRuntimeConfigSnapshot();
  });

  it("refuses an unlisted external send before credentials or transport", async () => {
    const tool = toolFor([{ channel: "telegram", to: "111" }]);
    await expect(
      tool.execute("send", { action: "send", channel: "telegram", target: "222", message: "hi" }),
    ).rejects.toThrow(
      "This scheduled run may not message telegram 222. The automation has no delivery, and that destination is not on its delivery.allowMessageTargets list. Do not retry with another destination: end the run with your reply, which becomes the result.",
    );
    expect(runMessageAction).not.toHaveBeenCalled();
    expect(commandSecretGateway.resolveCommandSecretRefsViaGateway).not.toHaveBeenCalled();
  });

  it("refuses every external write when the job lists no destination", async () => {
    const tool = toolFor([]);
    await expect(
      tool.execute("poll", {
        action: "poll",
        channel: "telegram",
        target: "111",
        pollQuestion: "Lunch?",
        pollOption: ["Yes", "No"],
      }),
    ).rejects.toThrow(refusal);
    expect(runMessageAction).not.toHaveBeenCalled();
  });

  it("refuses a send that names no channel", async () => {
    const tool = toolFor([{ channel: "telegram", to: "111" }]);
    await expect(
      tool.execute("send", { action: "send", target: "111", message: "hi" }),
    ).rejects.toThrow(refusal);
    expect(runMessageAction).not.toHaveBeenCalled();
  });

  it("sends to a listed destination", async () => {
    const tool = toolFor([{ channel: "telegram", to: "telegram:111" }]);
    await tool.execute("send", {
      action: "send",
      channel: "telegram",
      target: "111",
      message: "hi",
    });
    expect(runMessageAction).toHaveBeenCalledTimes(1);
  });

  it("refuses a listed destination on another account", async () => {
    const tool = toolFor([{ channel: "telegram", to: "111", accountId: "work" }]);
    await expect(
      tool.execute("send", { action: "send", channel: "telegram", target: "111", message: "hi" }),
    ).rejects.toThrow(refusal);
    expect(runMessageAction).not.toHaveBeenCalled();
  });

  it("leaves reads available", async () => {
    const tool = toolFor([]);
    const outcome = await tool
      .execute("read", { action: "read", channel: "telegram", target: "222" })
      .catch((error: unknown) => error);
    expect(String(outcome)).not.toContain(refusal);
    expect(runMessageAction).toHaveBeenCalledTimes(1);
  });

  it("leaves a run with delivery unrestricted", async () => {
    const tool = toolFor(undefined);
    await tool.execute("send", {
      action: "send",
      channel: "telegram",
      target: "222",
      message: "hi",
    });
    expect(runMessageAction).toHaveBeenCalledTimes(1);
  });
});
