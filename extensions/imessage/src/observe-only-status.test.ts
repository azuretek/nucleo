import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import { resolveIMessageAccount } from "./accounts.js";
import { imessagePlugin } from "./channel.js";
import { IMessageConfigSchema } from "./config-schema.js";
import { collectIMessageObserveOnlyWarnings } from "./doctor.js";

const observing: OpenClawConfig = {
  channels: {
    imessage: {
      observeOnly: true,
      accounts: { work: { observeOnly: false }, shadow: { observeOnly: true } },
    },
  },
} as OpenClawConfig;

describe("observe-only config, doctor and status", () => {
  it("accepts observeOnly at the channel and on an account and refuses a non-boolean", () => {
    const parsed = IMessageConfigSchema.parse({
      observeOnly: true,
      accounts: { a: { observeOnly: true } },
    });
    expect(parsed.observeOnly).toBe(true);
    expect(parsed.accounts?.a?.observeOnly).toBe(true);
    expect(IMessageConfigSchema.safeParse({ observeOnly: "yes" }).success).toBe(false);
  });

  it("names every observe-only account in doctor and none when it is off", () => {
    expect(collectIMessageObserveOnlyWarnings(observing)).toEqual([
      "- channels.imessage.accounts.shadow: observe-only; it logs a routing decision for every message but dispatches nothing to any agent and sends nothing. Remove observeOnly to go live.",
    ]);
    expect(
      collectIMessageObserveOnlyWarnings({ channels: { imessage: {} } } as OpenClawConfig),
    ).toEqual([]);
  });

  it("reports mode observe-only in the account status snapshot", async () => {
    const snapshot = async (accountId: string) =>
      await imessagePlugin.status!.buildAccountSnapshot!({
        account: resolveIMessageAccount({ cfg: observing, accountId }),
        cfg: observing,
      } as never);
    expect(await snapshot("shadow")).toMatchObject({ mode: "observe-only" });
    expect(await snapshot("work")).not.toHaveProperty("mode");
  });
});
