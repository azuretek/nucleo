import { describe, expect, it } from "vitest";
import {
  collectRuntimeConfigAssignments,
  secretTargetRegistryEntries,
} from "../../secret-contract-api.js";
import { IMessageConfigSchema } from "../config-schema.js";
import { collectIMessageTransportWarnings } from "../doctor.js";
import { resolveCuateAccount } from "./account.js";

const ref = (id: string) => ({ source: "exec" as const, provider: "vault", id });
const cuate = {
  url: "https://mac.example.ts.net",
  tokenRef: ref("cuate-token"),
  hook: { secretRef: ref("cuate-hook-secret"), keyRef: ref("cuate-hook-key") },
};

describe("iMessage transport config", () => {
  it("keeps configs without a transport valid, so imsg stays the default", () => {
    expect(IMessageConfigSchema.safeParse({ cliPath: "imsg" }).success).toBe(true);
  });

  it("accepts the cuate transport with SecretRefs", () => {
    const parsed = IMessageConfigSchema.safeParse({
      transport: "cuate",
      cuate: { ...cuate, catchUp: false },
    });
    expect(parsed.success).toBe(true);
  });

  it("refuses a Cuate credential written inline", () => {
    const parsed = IMessageConfigSchema.safeParse({
      transport: "cuate",
      cuate: { ...cuate, tokenRef: "plain-token" },
    });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain("never written inline");
  });

  it("refuses plain http except on loopback, and a URL carrying credentials", () => {
    expect(
      IMessageConfigSchema.safeParse({
        transport: "cuate",
        cuate: { ...cuate, url: "http://mac.example.ts.net" },
      }).success,
    ).toBe(false);
    expect(
      IMessageConfigSchema.safeParse({
        transport: "cuate",
        cuate: { ...cuate, url: "https://user:pw@mac.example.ts.net" },
      }).success,
    ).toBe(false);
    expect(
      IMessageConfigSchema.safeParse({
        transport: "cuate",
        cuate: { ...cuate, url: "http://127.0.0.1:7447" },
      }).success,
    ).toBe(true);
  });

  it("requires a cuate block for transport cuate, at the root or on the account", () => {
    expect(IMessageConfigSchema.safeParse({ transport: "cuate" }).success).toBe(false);
    expect(
      IMessageConfigSchema.safeParse({ accounts: { work: { transport: "cuate" } } }).success,
    ).toBe(false);
    expect(
      IMessageConfigSchema.safeParse({ cuate, accounts: { work: { transport: "cuate" } } }).success,
    ).toBe(true);
  });

  it("refuses an unknown transport and unknown cuate keys", () => {
    expect(IMessageConfigSchema.safeParse({ transport: "bluebubbles" }).success).toBe(false);
    expect(
      IMessageConfigSchema.safeParse({ transport: "cuate", cuate: { ...cuate, token: "x" } })
        .success,
    ).toBe(false);
  });
});

describe("iMessage doctor on the cuate transport", () => {
  it("names imsg keys the cuate transport ignores", () => {
    const warnings = collectIMessageTransportWarnings({
      channels: {
        imessage: { transport: "cuate", cuate, cliPath: "/opt/imsg", manageBridge: false },
      },
    } as never);
    expect(warnings).toEqual([
      '- channels.imessage: transport "cuate" ignores cliPath, manageBridge; the Cuate server on the Mac owns Messages and its bridge.',
    ]);
  });

  it("says nothing for an imsg account", () => {
    expect(
      collectIMessageTransportWarnings({
        channels: { imessage: { cliPath: "/opt/imsg" } },
      } as never),
    ).toEqual([]);
  });
});

describe("Cuate secrets", () => {
  it("registers the three credentials at the root and on accounts", () => {
    expect(secretTargetRegistryEntries.map((entry) => entry.pathPattern).toSorted()).toEqual([
      "channels.imessage.accounts.*.cuate.hook.keyRef",
      "channels.imessage.accounts.*.cuate.hook.secretRef",
      "channels.imessage.accounts.*.cuate.tokenRef",
      "channels.imessage.cuate.hook.keyRef",
      "channels.imessage.cuate.hook.secretRef",
      "channels.imessage.cuate.tokenRef",
    ]);
  });

  it("resolves refs only for accounts that use the cuate transport", () => {
    const resolve = (config: Record<string, unknown>) => {
      const context = {
        sourceConfig: config,
        env: {},
        assignments: [] as Array<{ path: string }>,
        warnings: [] as unknown[],
        warningKeys: new Set<string>(),
        cache: {},
      };
      collectRuntimeConfigAssignments({
        config: config as never,
        defaults: undefined,
        context: context as never,
      });
      return context.assignments.map((assignment) => assignment.path).toSorted();
    };
    expect(resolve({ channels: { imessage: { transport: "cuate", cuate } } })).toEqual([
      "channels.imessage.cuate.hook.keyRef",
      "channels.imessage.cuate.hook.secretRef",
      "channels.imessage.cuate.tokenRef",
    ]);
    expect(resolve({ channels: { imessage: { cuate } } })).toEqual([]);
  });

  it("reads resolved values, and refuses an account whose refs did not resolve", () => {
    const resolved = resolveCuateAccount({
      accountId: "default",
      config: {
        transport: "cuate",
        cuate: {
          url: cuate.url,
          tokenRef: "tok",
          hook: { secretRef: "s1\ns2", keyRef: "k1 " + Buffer.alloc(32, 1).toString("base64url") },
        },
      },
    });
    expect(resolved).toMatchObject({
      url: cuate.url,
      token: "tok",
      secrets: ["s1", "s2"],
      catchUp: true,
    });
    expect(resolved.keys.get("k1")?.length).toBe(32);
    expect(() =>
      resolveCuateAccount({ accountId: "default", config: { transport: "cuate", cuate } }),
    ).toThrow();
  });
});
