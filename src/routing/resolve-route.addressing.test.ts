import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveAgentRoute } from "./resolve-route.js";

describe("route binding addressing", () => {
  it("carries the matched binding's addressing policy on the route", () => {
    const cfg: OpenClawConfig = {
      agents: { ownership: "explicit", entries: { main: {}, "guest-ann": {} } },
      bindings: [
        {
          agentId: "guest-ann",
          match: { channel: "imessage", peer: { kind: "direct", id: "+15550100002" } },
          addressing: { mode: "triggers", triggers: ["^\\s*robo\\b"] },
        },
        { agentId: "main", match: { channel: "discord", accountId: "*" } },
      ],
    };
    const guest = resolveAgentRoute({
      cfg,
      channel: "imessage",
      peer: { kind: "direct", id: "+15550100002" },
    });
    expect(guest).toMatchObject({
      agentId: "guest-ann",
      addressing: { mode: "triggers", triggers: ["^\\s*robo\\b"] },
    });
    const other = resolveAgentRoute({ cfg, channel: "discord", accountId: "default" });
    expect(other.agentId).toBe("main");
    expect(other.addressing).toBeUndefined();
  });
});
