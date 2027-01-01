// Guards the iMessage channel for configs that set none of the Núcleo keys
// (transport, cuate, inboundServices, selfChat, requireBinding, manageBridge,
// observeOnly, binding addressing). Each case pins the behaviour of the pinned upstream
// release, as its own tests in this directory describe it.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectRuntimeConfigAssignments,
  secretTargetRegistryEntries,
} from "../secret-contract-api.js";
import { IMESSAGE_ACTION_NAMES } from "./actions-contract.js";
import { isIMessageApprovalServiceAllowed } from "./approval-auth.js";
import { markIMessageChatRead, sendIMessageTyping } from "./chat.js";
import { IMessageRpcClient } from "./client.js";
import { IMessageConfigSchema } from "./config-schema.js";
import { resolveIMessageConversationRoute } from "./conversation-route.js";
import { imessageDoctor } from "./doctor.js";
import { describeIMessageMessageTool } from "./message-tool-api.js";
import { createInboundDecisionParams } from "./monitor/inbound-decision.test-support.js";
import { resolveIMessageInboundDecision } from "./monitor/inbound-processing.js";
import { parseIMessageNotification } from "./monitor/parse-notification.js";
import { setCachedIMessagePrivateApiStatus } from "./private-api-status.js";
import { installIMessageStateRuntimeForTest } from "./test-support/runtime.js";

// The real resolver runs; the spy only records whether and when a route was resolved.
vi.mock("./conversation-route.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./conversation-route.js")>();
  return {
    ...actual,
    resolveIMessageConversationRoute: vi.fn(actual.resolveIMessageConversationRoute),
  };
});

const STRANGER = "+15550100009";

beforeEach(() => {
  installIMessageStateRuntimeForTest();
  vi.mocked(resolveIMessageConversationRoute).mockClear();
});

describe("inbound routing and admission without the new keys", () => {
  it("routes an unbound sender to the default agent", async () => {
    const decision = await resolveIMessageInboundDecision(
      createInboundDecisionParams({ cfg: { agents: { entries: { main: {} } } } }),
    );
    expect(decision).toMatchObject({
      kind: "dispatch",
      route: { agentId: "main", matchedBy: "default" },
    });
  });

  it("resolves the route before admission, so a refused sender still costs one route lookup", async () => {
    const decision = await resolveIMessageInboundDecision(
      createInboundDecisionParams({
        dmPolicy: "allowlist",
        allowFrom: ["+15550100001"],
        message: { sender: STRANGER },
      }),
    );
    expect(decision).toEqual({ kind: "drop", reason: "dmPolicy blocked" });
    expect(resolveIMessageConversationRoute).toHaveBeenCalledOnce();
    expect(vi.mocked(resolveIMessageConversationRoute).mock.calls[0]?.[0]).not.toHaveProperty(
      "requireBinding",
      true,
    );
  });

  it("keeps upstream's routing error for an unbound sender under explicit ownership", async () => {
    const params = createInboundDecisionParams({
      cfg: { agents: { ownership: "explicit", entries: { main: {} } } } as never,
      dmPolicy: "allowlist",
      allowFrom: ["+15550100001"],
      message: { sender: STRANGER },
    });
    const upstream = await resolveIMessageConversationRoute({
      cfg: params.cfg,
      accountId: "default",
      isGroup: false,
      peerId: STRANGER,
      sender: STRANGER,
    }).then(
      () => "resolved",
      (error: unknown) => String(error),
    );
    const ours = await resolveIMessageInboundDecision(params).then(
      (decision) => (decision.kind === "drop" ? "resolved" : decision.kind),
      (error: unknown) => String(error),
    );
    expect(ours).toBe(upstream);
  });

  it.each([
    [{ dmPolicy: "pairing" as const, allowFrom: [] }, { kind: "pairing" }],
    [{ dmPolicy: "disabled" as const }, { kind: "drop", reason: "dmPolicy disabled" }],
    [{ dmPolicy: "open" as const, allowFrom: ["*"] }, { kind: "dispatch" }],
  ])("applies dmPolicy %j as upstream does", async (policy, expected) => {
    const decision = await resolveIMessageInboundDecision(
      createInboundDecisionParams({ ...policy, message: { sender: STRANGER } }),
    );
    expect(decision).toMatchObject(expected);
  });

  it.each([["iMessage"], ["SMS"], ["RCS"], [undefined], ["SatelliteSMS"]])(
    "admits a message whatever its service (%j)",
    async (service) => {
      const decision = await resolveIMessageInboundDecision(
        createInboundDecisionParams({ message: { service } }),
      );
      expect(decision.kind).toBe("dispatch");
    },
  );

  it("hands the agent the whole message body, with no addressing trigger stripped", async () => {
    const decision = await resolveIMessageInboundDecision(
      createInboundDecisionParams({ message: { text: "@claw hello" } }),
    );
    expect(decision).toMatchObject({ kind: "dispatch", bodyText: "@claw hello" });
    expect(decision).not.toHaveProperty("agentBodyText");
  });

  it("routes the owner's self-chat as upstream does, with no owner agent reserved", async () => {
    const decision = await resolveIMessageInboundDecision(
      createInboundDecisionParams({
        cfg: { agents: { entries: { main: {} } } },
        message: {
          sender: "+15550100001",
          chat_identifier: "+15550100001",
          destination_caller_id: "+15550100001",
          is_from_me: false,
          service: "SMS",
        },
      }),
    );
    expect(decision).not.toEqual({ kind: "drop", reason: "self-chat reflection" });
    expect(decision).not.toEqual({ kind: "drop", reason: "service not allowed" });
  });
});

describe("imsg payloads without the new keys", () => {
  it("accepts a row whatever imsg puts in service, as upstream's parser does", () => {
    expect(parseIMessageNotification({ message: { text: "hi", service: 7 } })).not.toBeNull();
  });

  it("hands the row on with imsg's own service value", () => {
    expect(parseIMessageNotification({ message: { service: "imessage" } })?.service).toBe(
      "imessage",
    );
  });
});

describe("approvals without the new keys", () => {
  it.each([["iMessage"], ["SMS"], ["RCS"], [undefined], [null]])(
    "lets a tapback or poll vote over %j resolve",
    (service) => {
      expect(
        isIMessageApprovalServiceAllowed({
          cfg: { channels: { imessage: { allowFrom: ["*"] } } },
          service,
        }),
      ).toBe(true);
    },
  );
});

describe("typing and read receipts on the default transport", () => {
  it("sends both through imsg rpc, as upstream does", async () => {
    const client = new IMessageRpcClient();
    const request = vi.spyOn(client, "request").mockResolvedValue(undefined);
    const opts = { cfg: { channels: { imessage: {} } }, client };

    await sendIMessageTyping("chat_id:7", true, opts);
    await markIMessageChatRead("chat_id:7", opts);

    expect(request.mock.calls).toEqual([
      ["typing", { chat_id: 7, typing: true }],
      ["read", { chat_id: 7 }],
    ]);
  });
});

describe("message actions on the default transport", () => {
  it("advertises every upstream action, reactions and edits included", () => {
    setCachedIMessagePrivateApiStatus("imsg-parity-guard", {
      available: true,
      v2Ready: true,
      selectors: {
        editMessage: true,
        retractMessagePart: true,
        pollPayloadMessage: true,
        pollVoteMessage: true,
      },
      rpcMethods: ["typing", "read", "poll.vote"],
    });
    const discovery = describeIMessageMessageTool({
      cfg: { channels: { imessage: { cliPath: "imsg-parity-guard" } } },
      currentChannelId: "chat_id:1",
      chatType: "group",
    });
    // Discovery offers sendAttachment under its message-tool name, upload-file.
    const upstreamActions = IMESSAGE_ACTION_NAMES.map((action) =>
      action === "sendAttachment" ? "upload-file" : action,
    );
    expect(discovery?.actions?.toSorted()).toEqual(upstreamActions.toSorted());
  });
});

describe("doctor, validation and secrets without the new keys", () => {
  const upstreamShaped = {
    cliPath: "imsg",
    dbPath: "/var/fixture/messages/chat.db",
    sendTransport: "auto",
    dmPolicy: "pairing",
    probeTimeoutMs: 5000,
    accounts: { work: { cliPath: "/opt/imsg-work", dbPath: "/var/fixture/work/chat.db" } },
  };

  it("validates an upstream-shaped config with no new issues or keys", () => {
    const parsed = IMessageConfigSchema.safeParse(upstreamShaped);
    expect(parsed.success).toBe(true);
    for (const key of ["transport", "cuate", "inboundServices", "selfChat", "requireBinding"]) {
      expect(parsed.data).not.toHaveProperty(key);
    }
    expect(parsed.data).not.toHaveProperty("manageBridge");
    expect(parsed.data).not.toHaveProperty("observeOnly");
  });

  it("says nothing in doctor for a single upstream-shaped account", async () => {
    const warnings = await imessageDoctor.collectPreviewWarnings?.({
      cfg: { channels: { imessage: { cliPath: "imsg", probeTimeoutMs: 5000 } } } as never,
      doctorFixCommand: "openclaw doctor --fix",
    });
    expect(warnings).toEqual([]);
  });

  it("resolves no secrets and warns about none", () => {
    const context = {
      assignments: [] as unknown[],
      warnings: [] as unknown[],
      warningKeys: new Set<string>(),
      cache: {},
    };
    collectRuntimeConfigAssignments({
      config: { channels: { imessage: upstreamShaped } } as never,
      defaults: undefined,
      context: context as never,
    });
    expect(context.assignments).toEqual([]);
    expect(context.warnings).toEqual([]);
    for (const entry of secretTargetRegistryEntries) {
      expect(entry.id).toMatch(/\.cuate\./);
    }
  });
});
