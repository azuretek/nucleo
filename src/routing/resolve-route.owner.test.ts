import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { BindingsSchema } from "../config/zod-schema.agents.js";
import { resolveAgentRoute, resolveOwnerAgentRoute } from "./resolve-route.js";

const FRIEND = "+15550100002";
const robo = { mode: "triggers" as const, triggers: ["^\\s*robo\\b"] };
const ordinaryFriend = {
  agentId: "guest-ann",
  match: { channel: "imessage", peer: { kind: "direct" as const, id: FRIEND } },
};

function cfg(bindings: OpenClawConfig["bindings"]): OpenClawConfig {
  return {
    session: { dmScope: "per-channel-peer" },
    agents: { entries: { main: {}, "guest-ann": {}, "guest-bo": {} } },
    bindings,
  };
}

const friendChat = { kind: "direct" as const, id: FRIEND };
const groupChat = { kind: "group" as const, id: "9" };

describe("owner bindings", () => {
  it("routes the owner's message in a chat to the agent its owner binding names", () => {
    const config = cfg([
      ordinaryFriend,
      {
        agentId: "guest-bo",
        match: { channel: "imessage", peer: friendChat, from: "owner" },
        addressing: robo,
      },
    ]);
    expect(
      resolveOwnerAgentRoute({ cfg: config, channel: "imessage", peer: friendChat }),
    ).toMatchObject({ agentId: "guest-bo", matchedBy: "binding.peer", addressing: robo });
    // The friend's own messages in that chat keep their ordinary binding.
    expect(resolveAgentRoute({ cfg: config, channel: "imessage", peer: friendChat })).toMatchObject(
      { agentId: "guest-ann", matchedBy: "binding.peer" },
    );
  });

  it("prefers a specific owner binding to a broad one, whatever their order", () => {
    const config = cfg([
      { agentId: "main", match: { channel: "imessage", from: "owner" }, addressing: robo },
      {
        agentId: "guest-bo",
        match: { channel: "imessage", peer: groupChat, from: "owner" },
        addressing: robo,
      },
    ]);
    expect(
      resolveOwnerAgentRoute({ cfg: config, channel: "imessage", peer: groupChat }),
    ).toMatchObject({ agentId: "guest-bo", matchedBy: "binding.peer" });
    // The broad owner binding is the default for every other chat.
    expect(
      resolveOwnerAgentRoute({ cfg: config, channel: "imessage", peer: friendChat }),
    ).toMatchObject({ agentId: "main", matchedBy: "binding.account" });
  });

  it("takes the first owner binding in config order within a tier", () => {
    const config = cfg([
      { agentId: "guest-bo", match: { channel: "imessage", from: "owner" }, addressing: robo },
      { agentId: "main", match: { channel: "imessage", from: "owner" }, addressing: robo },
    ]);
    expect(
      resolveOwnerAgentRoute({ cfg: config, channel: "imessage", peer: friendChat }),
    ).toMatchObject({ agentId: "guest-bo" });
  });

  it("returns no route when no owner binding matches, never the default agent", () => {
    const config = cfg([
      ordinaryFriend,
      {
        agentId: "guest-bo",
        match: { channel: "imessage", peer: groupChat, from: "owner" },
        addressing: robo,
      },
      { agentId: "main", match: { channel: "imessage" } },
    ]);
    expect(resolveOwnerAgentRoute({ cfg: config, channel: "imessage", peer: friendChat })).toBe(
      null,
    );
    expect(resolveOwnerAgentRoute({ cfg: cfg([]), channel: "imessage", peer: friendChat })).toBe(
      null,
    );
  });

  it("keeps account scoping for owner bindings", () => {
    const config = cfg([
      {
        agentId: "guest-bo",
        match: { channel: "imessage", accountId: "work", from: "owner" },
        addressing: robo,
      },
    ]);
    expect(
      resolveOwnerAgentRoute({
        cfg: config,
        channel: "imessage",
        accountId: "work",
        peer: friendChat,
      }),
    ).toMatchObject({ agentId: "guest-bo", matchedBy: "binding.account" });
    expect(
      resolveOwnerAgentRoute({ cfg: config, channel: "imessage", peer: friendChat }),
    ).toBeNull();
  });

  it("never lets an owner binding take anyone else's message", () => {
    const config = cfg([
      { agentId: "guest-bo", match: { channel: "imessage", from: "owner" }, addressing: robo },
      {
        agentId: "guest-bo",
        match: { channel: "imessage", peer: friendChat, from: "owner" },
        addressing: robo,
      },
    ]);
    expect(
      resolveAgentRoute({
        cfg: config,
        channel: "imessage",
        peer: friendChat,
        defaultAgentId: "main",
      }),
    ).toMatchObject({ agentId: "main", matchedBy: "default" });
  });
});

describe("owner binding switches", () => {
  const broad = {
    agentId: "main",
    match: { channel: "imessage", from: "owner" as const },
    addressing: robo,
  };
  const narrow = {
    agentId: "guest-bo",
    match: { channel: "imessage", peer: friendChat, from: "owner" as const },
    addressing: robo,
  };

  it("skips a binding switched off with owner.enabled false, so a broader one answers", () => {
    const config = cfg([{ ...narrow, owner: { enabled: false } }, broad]);
    expect(
      resolveOwnerAgentRoute({ cfg: config, channel: "imessage", peer: friendChat }),
    ).toMatchObject({ agentId: "main", matchedBy: "binding.account" });
  });

  it.each([
    ["globally", { ownerBindings: { enabled: false } }],
    ["for the channel", { ownerBindings: { channels: { imessage: { enabled: false } } } }],
  ])("drops every owner message when owner bindings are switched off %s", (_, messages) => {
    const config = { ...cfg([narrow, broad]), messages };
    expect(resolveOwnerAgentRoute({ cfg: config, channel: "imessage", peer: friendChat })).toBe(
      null,
    );
  });

  it("carries the binding's answer policy on the route", () => {
    const config = cfg([{ ...narrow, owner: { reply: "private", confirm: "always" } }]);
    expect(
      resolveOwnerAgentRoute({ cfg: config, channel: "imessage", peer: friendChat })?.owner,
    ).toMatchObject({ reply: "private", confirm: "always", confirmTimeoutMs: 300_000 });
    expect(
      resolveAgentRoute({ cfg: cfg([ordinaryFriend]), channel: "imessage", peer: friendChat }),
    ).not.toHaveProperty("owner");
  });

  it("refuses binding.owner on a binding that is not an owner binding", () => {
    expect(
      BindingsSchema.safeParse([{ ...ordinaryFriend, owner: { confirm: "always" } }]).success,
    ).toBe(false);
  });
});

describe("match.from in config", () => {
  it("accepts an owner binding with trigger addressing", () => {
    const binding = {
      agentId: "guest-bo",
      match: { channel: "imessage", peer: friendChat, from: "owner" },
      addressing: robo,
    };
    expect(BindingsSchema.parse([binding])).toEqual([binding]);
  });

  it.each([
    ["no addressing", {}],
    ["mode always", { addressing: { mode: "always" } }],
    ["mode mention", { addressing: { mode: "mention" } }],
    ["triggers without a list", { addressing: { mode: "triggers" } }],
  ])("refuses an owner binding with %s", (_, extra) => {
    expect(
      BindingsSchema.safeParse([
        { agentId: "main", match: { channel: "imessage", from: "owner" }, ...extra },
      ]).success,
    ).toBe(false);
  });

  it("refuses any other sender value and match.from on an ACP binding", () => {
    expect(
      BindingsSchema.safeParse([
        { agentId: "main", match: { channel: "imessage", from: "anyone" }, addressing: robo },
      ]).success,
    ).toBe(false);
    expect(
      BindingsSchema.safeParse([
        {
          type: "acp",
          agentId: "main",
          match: { channel: "imessage", peer: friendChat, from: "owner" },
        },
      ]).success,
    ).toBe(false);
  });
});
